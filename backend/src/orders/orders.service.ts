import { Injectable, NotFoundException, BadRequestException, ForbiddenException, ServiceUnavailableException, Inject } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { isUUID } from 'class-validator';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const Stripe = require('stripe');
import { Order, OrderStatus, Ticket, TicketStatus, TicketRevocation, TicketRevocationSeatAction, Seat, SeatStatus, Event, EventStatus, VenueSection, SpecialCode, EventReferral, ScannerAccess, ScannerAccessStatus, UserRole, PaymentMethod, PaymentMethodType, OrganizerPayout } from '../database/entities';
import { User } from '../database/entities/user.entity';
import { nanoid } from 'nanoid';
import { createHash, createHmac, timingSafeEqual, randomUUID } from 'crypto';
import * as QRCode from 'qrcode';
import { MailService } from '../common/services/mail.service';
import { NotificationSettingsService } from '../notifications/notification-settings.service';
import { isValidEmailFormat, suggestEmailFix } from '../common/utils/email-typo';
import { MarketingService } from '../marketing/marketing.service';
import { RevokeTicketsDto } from './dto/revoke-tickets.dto';
import { IssueCourtesyTicketsDto } from './dto/issue-courtesy-tickets.dto';
import { FreeRegistrationDto } from './dto/free-registration.dto';
import { disputeWithholdsPayout, organizerDisputeAdjustment } from '../common/utils/order-disputes';
import { OrganizerPayoutVerification, payoutOrderFingerprint } from '../common/utils/organizer-payout-verification';

/**
 * Service constants for fee calculation.
 */
const LPTICKET_FEE_RATE = 0.0302; // 3.02% platform fee
const LPTICKET_FIXED_FEE_PER_TICKET = 1.98;
const STRIPE_PERCENTAGE = 0.029; // 2.9% Stripe variable fee
const STRIPE_FIXED = 0.30; // $0.30 Stripe fixed fee per transaction
const USER_PURCHASES_CACHE_TTL = 30_000;
const TICKET_EMAIL_DEDUPE_WINDOW_MS = 2 * 60_000;
const DOOR_SALE_TAP_TO_PAY_CHANNEL = 'door_sale_tap_to_pay';
const STRIPE_FEE_RECONCILIATION_PENDING = 'pending';
const STRIPE_FEE_RECONCILIATION_RECONCILED = 'reconciled';
const STRIPE_FEE_RECONCILIATION_NOT_REQUIRED = 'not_required';
const KLARNA_SUPPORTED_CURRENCIES = new Set([
  'aud', 'cad', 'chf', 'czk', 'dkk', 'eur', 'gbp', 'nok', 'nzd', 'pln', 'ron', 'sek', 'usd',
]);

type EventInventorySummary = {
  totalCapacity: number;
  availableTickets: number;
  soldTickets: number;
  courtesyTickets: number;
  blockedTickets: number;
  heldTickets: number;
};

/**
 * OrdersService
 * EN: Core logic for managing orders, payments via Stripe, ticket issuance,
 *     ticket validation (scanning), sales/attendee reporting, door sales,
 *     reminders, free invitations and seat blocking. Ownership-checked.
 * ES: Lógica central para gestionar órdenes, pagos vía Stripe, emisión de
 *     tickets, validación de tickets (escaneo), reportes de ventas/asistentes,
 *     ventas en puerta, recordatorios, invitaciones gratis y bloqueo de
 *     asientos. Con verificación de propiedad.
 */
@Injectable()
export class OrdersService {
  @Inject(NotificationSettingsService)
  private readonly notifications: NotificationSettingsService;
  private stripe: any;

  constructor(
    @InjectRepository(Order)
    private readonly orderRepo: Repository<Order>,
    @InjectRepository(Ticket)
    private readonly ticketRepo: Repository<Ticket>,
    @InjectRepository(Seat)
    private readonly seatRepo: Repository<Seat>,
    @InjectRepository(Event)
    private readonly eventRepo: Repository<Event>,
    @InjectRepository(VenueSection)
    private readonly sectionRepo: Repository<VenueSection>,
    @InjectRepository(SpecialCode)
    private readonly specialCodeRepo: Repository<SpecialCode>,
    @InjectRepository(ScannerAccess)
    private readonly scannerAccessRepo: Repository<ScannerAccess>,
    @InjectRepository(PaymentMethod)
    private readonly paymentMethodRepo: Repository<PaymentMethod>,
    @InjectRepository(OrganizerPayout)
    private readonly organizerPayoutRepo: Repository<OrganizerPayout>,
    private readonly configService: ConfigService,
    private readonly mailService: MailService,
    private readonly marketingService: MarketingService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
    @InjectRepository(EventReferral)
    private readonly referralRepo: Repository<EventReferral>,
  ) {
    const mode = this.configService.get('STRIPE_MODE') || 'test';
    const key = mode === 'production'
      ? this.configService.get('STRIPE_SECRET_KEY_PROD')
      : (this.configService.get('STRIPE_SECRET_KEY_TEST') || this.configService.get('STRIPE_SECRET_KEY'));
    console.log(`Stripe mode: ${mode} | Key: ${key ? `${key.substring(0, 7)}...${key.substring(key.length - 4)}` : 'MISSING'}`);
    if (key) {
      this.stripe = new Stripe(key, {
        apiVersion: '2024-12-18.acacia' as any,
      });
    }
  }

  /**
   * Single source of truth for an event's inventory. A courtesy occupies one
   * place but is never reported as either a paid sale or an extra block.
   */
  private buildEventInventorySummary(
    sections: VenueSection[],
    seats: Seat[],
    tickets: Ticket[],
    orders: Order[],
  ): EventInventorySummary {
    const orderById = new Map(orders.map((order) => [order.id, order]));
    const validTickets = tickets.filter((ticket) =>
      ticket.status === TicketStatus.ACTIVE || ticket.status === TicketStatus.USED,
    );
    const courtesyTickets = validTickets.filter((ticket) => {
      const order = orderById.get(ticket.orderId);
      return order?.salesChannel === 'complimentary'
        || (Number(ticket.price || 0) === 0 && Number(order?.total || 0) === 0);
    });
    const courtesyTicketIds = new Set(courtesyTickets.map((ticket) => ticket.id));
    const occupiedSeatIds = new Set(validTickets.map((ticket) => ticket.seatId).filter(Boolean));
    const now = new Date();

    const totalCapacity = sections.reduce((sum, section) => {
      if (section.sectionType === 'stage' || section.sectionType === 'decor') return sum;
      if (section.sectionType === 'standing') return sum + Math.max(0, Number(section.capacity) || 0);
      const sectionSeats = seats.filter((seat) => seat.sectionId === section.id);
      return sum + (sectionSeats.length || Math.max(0, Number(section.rows || 0) * Number(section.seatsPerRow || 0)));
    }, 0);

    let blockedTickets = 0;
    let heldTickets = 0;
    let orphanSoldSeats = 0;
    for (const seat of seats) {
      if (seat.status === SeatStatus.SOLD && !occupiedSeatIds.has(seat.id)) {
        // Preserve capacity for a legacy sold seat even when its historical
        // ticket record is unavailable.
        orphanSoldSeats++;
        continue;
      }
      if (seat.status !== SeatStatus.LOCKED || occupiedSeatIds.has(seat.id)) continue;
      if (seat.lockExpiresAt && seat.lockExpiresAt > now) heldTickets++;
      else blockedTickets++;
    }

    const soldTickets = validTickets.filter((ticket) => !courtesyTicketIds.has(ticket.id)).length + orphanSoldSeats;
    const availableTickets = Math.max(0, totalCapacity - soldTickets - courtesyTickets.length - blockedTickets - heldTickets);
    return {
      totalCapacity,
      availableTickets,
      soldTickets,
      courtesyTickets: courtesyTickets.length,
      blockedTickets,
      heldTickets,
    };
  }

  private async getOrCreateStripeCustomer(userId: string, email?: string): Promise<string | null> {
    if (!this.stripe) return null;
    const user = await this.orderRepo.manager.findOne(User, {
      where: { id: userId },
      select: ['id', 'email', 'firstName', 'lastName', 'stripeCustomerId'],
    });
    if (!user) return null;
    if (user.stripeCustomerId) return user.stripeCustomerId;
    const customer = await this.stripe.customers.create({
      email: email || user.email,
      name: `${user.firstName} ${user.lastName}`.trim(),
      metadata: { userId },
    });
    await this.orderRepo.manager.update(User, userId, { stripeCustomerId: customer.id });
    return customer.id;
  }

  /**
   * Helper to retrieve a seat's price, checking for specific price overrides
   * in the section's JSON configuration.
   * @param seat The seat entity to price
   */
  getSeatPrice(seat: Seat): number {
    const defaultPrice = Number(seat.section.price);
    try {
      if (!seat.section.seatsConfig) return defaultPrice;
      const config = JSON.parse(seat.section.seatsConfig);
      
      let seatKey = '';
      if (seat.rowLabel && seat.rowLabel !== 'GA') {
        seatKey = `${seat.rowLabel}-${seat.seatNumber}`;
      } else {
        seatKey = `seat-${seat.seatNumber}`;
      }

      const override = config[seatKey];
      if (override && override.price !== undefined && override.price !== null) {
        return Number(override.price);
      }
    } catch (e) {
      // Silently fall back to default price if JSON is invalid
    }
    return defaultPrice;
  }

  private async ensureCanSellAtDoor(user: any, eventId: string) {
    const event = await this.eventRepo.findOne({ where: { id: eventId } });
    if (!event) throw new NotFoundException('Event not found');
    if (user.role === UserRole.ADMIN || event.organizerId === user.id) {
      return event;
    }
    const access = await this.scannerAccessRepo.findOne({
      where: { eventId, userId: user.id, status: ScannerAccessStatus.APPROVED },
    });
    if (!access) {
      throw new ForbiddenException('You do not have permission to sell tickets for this event');
    }
    return event;
  }

  private roundMoney(value: number) {
    return Math.round((value + Number.EPSILON) * 100) / 100;
  }

  private ceilMoney(value: number) {
    return Math.ceil((value - Number.EPSILON) * 100) / 100;
  }

  /**
   * Official customer-facing formula for every new ticket purchase:
   * 3.02% + $1.98 per ticket, then a grossed-up 2.9% + $0.30 per order.
   * The gross-up makes the displayed processing amount cover the Stripe fee.
   */
  private calculateOrderFees(
    _event: Event,
    items: Array<{ price: number }>,
  ) {
    const baseTotal = this.roundMoney(items.reduce((sum, item) => sum + Number(item.price || 0), 0));
    if (baseTotal <= 0) return { baseTotal: 0, lpFee: 0, processingFee: 0, total: 0 };

    const lpFee = this.roundMoney(items.reduce(
      (sum, item) => sum + Number(item.price || 0) * LPTICKET_FEE_RATE + LPTICKET_FIXED_FEE_PER_TICKET,
      0,
    ));
    const amountBeforeProcessing = baseTotal + lpFee;
    const total = this.ceilMoney((amountBeforeProcessing + STRIPE_FIXED) / (1 - STRIPE_PERCENTAGE));
    const processingFee = this.roundMoney(total - amountBeforeProcessing);

    return { baseTotal, lpFee, processingFee, total };
  }

  private applyReferralDiscount(items: Array<{ price: number; [key: string]: any }>, discountPercent: number) {
    const originalTotal = this.roundMoney(items.reduce((sum, item) => sum + Number(item.price), 0));
    if (discountPercent > 0) {
      for (const item of items) {
        item.originalPrice = Number(item.price);
        item.discountPercent = discountPercent;
        item.price = this.roundMoney(item.originalPrice * (100 - discountPercent) / 100);
      }
    }
    return { originalTotal, discountPercent, discountAmount: this.roundMoney(originalTotal - items.reduce((sum, item) => sum + item.price, 0)) };
  }

  private assertMinimumTickets(event: Event, quantity: number) {
    const minimum = event.minTicketsPerTransaction ?? 1;
    if (!Number.isSafeInteger(quantity) || quantity < minimum) {
      throw new BadRequestException(`Debes seleccionar al menos ${minimum} entrada(s) por transacción.`);
    }
  }

  private assertSeatIds(seatIds: unknown): asserts seatIds is string[] {
    if (!Array.isArray(seatIds) || seatIds.length > 100
      || seatIds.some((id) => typeof id !== 'string' || id.length > 128)) {
      throw new BadRequestException('Selecciona una lista válida de hasta 100 entradas.');
    }
  }

  private calculateDoorSaleFees(
    event: Event,
    amount: number,
    quantity: number,
    _section?: VenueSection | null,
  ) {
    const safeQuantity = Math.max(1, Math.min(Number(quantity) || 1, event.maxTicketsPerTransaction || 10));
    const unitPrice = Math.max(0, Math.round(Number(amount || 0) * 100) / 100);
    if (unitPrice <= 0) throw new BadRequestException('Ingresa un monto válido.');

    return {
      unitPrice,
      quantity: safeQuantity,
      ...this.calculateOrderFees(
        event,
        Array.from({ length: safeQuantity }, () => ({ price: unitPrice })),
      ),
    };
  }

  private getPublicAppUrl() {
    const rawAppUrl = this.configService.get<string>('APP_URL');
    return rawAppUrl && !rawAppUrl.includes('localhost')
      ? (rawAppUrl.startsWith('http') ? rawAppUrl : `https://${rawAppUrl}`)
      : 'https://ticketsystem-jzgf.onrender.com';
  }

  private getPublicApiBaseUrl() {
    const rawApiUrl = this.configService.get<string>('API_URL');
    const fallbackApiUrl = 'https://ticketsystembackend.up.railway.app';
    const baseUrl = rawApiUrl && !rawApiUrl.includes('localhost')
      ? (rawApiUrl.startsWith('http') ? rawApiUrl : `https://${rawApiUrl}`)
      : fallbackApiUrl;
    return baseUrl.replace(/\/$/, '').replace(/\/api$/, '');
  }

  private getUserPurchasesCacheKey(kind: 'tickets' | 'orders', userId: string) {
    return `purchases:${kind}:${userId}:page:1`;
  }

  private async invalidateUserPurchasesCache(userId: string) {
    await Promise.all([
      this.cache.del(this.getUserPurchasesCacheKey('tickets', userId)),
      this.cache.del(this.getUserPurchasesCacheKey('orders', userId)),
    ]);
  }

  private getStripeCheckoutEventImages(event: Event) {
    const image = event.bannerImageUrl || event.imageUrl;
    if (!image || image.startsWith('data:')) {
      return image ? [`${this.getPublicApiBaseUrl()}/api/events/${event.slug}/og-image?kind=banner`] : [];
    }
    if (image.startsWith('http://') || image.startsWith('https://')) return [image];
    if (image.startsWith('/api/')) return [`${this.getPublicApiBaseUrl()}${image}`];
    if (image.startsWith('/')) return [`${this.getPublicApiBaseUrl()}${image}`];
    return [`${this.getPublicApiBaseUrl()}/${image}`];
  }

  /**
   * Klarna is deliberately limited to the public web Checkout flow. Setting
   * KLARNA_WEB_ENABLED=false is the emergency rollback switch; unsupported
   * event currencies remain card-only.
   */
  private getWebCheckoutPaymentMethodTypes(currency: string, requestedMethod?: 'card' | 'klarna', eventKlarnaEnabled = true) {
    if (requestedMethod && !['card', 'klarna'].includes(requestedMethod)) {
      throw new BadRequestException('Método de pago no válido.');
    }
    const configured = String(this.configService.get('KLARNA_WEB_ENABLED') ?? 'true').toLowerCase();
    const klarnaEnabled = eventKlarnaEnabled && !['false', '0', 'off', 'no'].includes(configured)
      && KLARNA_SUPPORTED_CURRENCIES.has(currency.toLowerCase());

    if (requestedMethod === 'card') return ['card'];
    if (requestedMethod === 'klarna') {
      if (!eventKlarnaEnabled) {
        throw new BadRequestException('Klarna está desactivado para este evento. Puedes pagar con tarjeta.');
      }
      if (!klarnaEnabled) {
        throw new BadRequestException('Klarna no está disponible para la moneda de este evento. Puedes pagar con tarjeta.');
      }
      return ['klarna'];
    }

    return klarnaEnabled ? ['card', 'klarna'] : ['card'];
  }

  private async resolvePurchaseCode(eventId: string, rawCode?: string) {
    const empty = { specialCode: null as string | null, specialCodeId: null as string | null, specialCodeOwnerId: null as string | null, referralCode: null as string | null, discountPercent: 0 };
    if (!rawCode?.trim()) return empty;
    const code = rawCode.trim().toUpperCase().replace(/\s+/g, '');
    const special = await this.specialCodeRepo.findOne({ where: { code } });
    if (special && (!special.eventId || special.eventId === eventId)) {
      if (!special.isActive) throw new BadRequestException('Este código especial no está activo.');
      return { specialCode: code, specialCodeId: special.id, specialCodeOwnerId: special.ownerUserId, referralCode: null, discountPercent: 0 };
    }
    const referral = await this.referralRepo.findOne({ where: { eventId, code } });
    if (!referral) throw new BadRequestException('Código no válido para este evento.');
    if (!referral.isActive) throw new BadRequestException('Este código no está activo.');
    return { ...empty, referralCode: referral.code, discountPercent: Number(referral.discountPercent || 0) };
  }

  private async assertReferralUserQuota(manager: EntityManager, referral: EventReferral, userId: string, quantity: number) {
    // Count every referral code for this event. A stricter previously used code
    // remains binding, so switching codes cannot reset or increase the benefit.
    const usage = await manager.getRepository(Order).createQueryBuilder('existingOrder')
      .leftJoin(EventReferral, 'usedReferral', 'usedReferral.eventId = existingOrder.eventId AND usedReferral.code = existingOrder.referralCode')
      .select('COALESCE(SUM(existingOrder.ticketCount), 0)', 'usedTickets')
      .addSelect('MIN(COALESCE(usedReferral.maxTicketsPerUser, 1))', 'previousLimit')
      .where('existingOrder.eventId = :eventId', { eventId: referral.eventId })
      .andWhere('existingOrder.userId = :userId', { userId })
      .andWhere('existingOrder.referralCode IS NOT NULL')
      .andWhere('existingOrder.status IN (:...statuses)', { statuses: [OrderStatus.PAID, OrderStatus.PENDING] })
      .getRawOne();
    const limit = Math.min(referral.maxTicketsPerUser ?? 1, Number(usage?.previousLimit ?? referral.maxTicketsPerUser ?? 1));
    const remaining = Math.max(0, limit - Number(usage?.usedTickets || 0));
    if (quantity > remaining) {
      throw new BadRequestException(`Este beneficio permite un máximo de ${limit} entrada(s) por usuario en este evento. Te quedan ${remaining}. Cada acompañante debe registrarse con su propia cuenta.`);
    }
  }

  private async saveCheckoutOrderWithReferralQuota(order: Order) {
    if (!order.referralCode) return this.orderRepo.save(order);

    return this.orderRepo.manager.transaction(async (manager) => {
      // Match free registration's lock order. The event lock also serializes
      // purchases by the same account using different referral codes.
      await manager.getRepository(Event).createQueryBuilder('event')
        .setLock('pessimistic_write').where('event.id = :eventId', { eventId: order.eventId }).getOne();
      const referral = await manager.getRepository(EventReferral)
        .createQueryBuilder('referral')
        .setLock('pessimistic_write')
        .where('referral.eventId = :eventId AND referral.code = :code', {
          eventId: order.eventId, code: order.referralCode,
        })
        .getOne();
      if (!referral || !referral.isActive) {
        throw new BadRequestException('Este código de referido ya no está disponible.');
      }

      await this.assertReferralUserQuota(manager, referral, order.userId, order.ticketCount);

      if (referral.maxTickets !== null && referral.maxTickets !== undefined) {
        const result = await manager.getRepository(Order)
          .createQueryBuilder('existingOrder')
          .select('COALESCE(SUM(existingOrder.ticketCount), 0)', 'usedTickets')
          .where('existingOrder.eventId = :eventId', { eventId: order.eventId })
          .andWhere('existingOrder.referralCode = :code', { code: order.referralCode })
          .andWhere('existingOrder.status IN (:...statuses)', { statuses: [OrderStatus.PAID, OrderStatus.PENDING] })
          .getRawOne();
        const usedTickets = Number(result?.usedTickets || 0);
        if (usedTickets + order.ticketCount > referral.maxTickets) {
          throw new BadRequestException(`El código ${referral.code} solo admite ${referral.maxTickets} entradas. Quedan ${Math.max(0, referral.maxTickets - usedTickets)} disponibles.`);
        }
      }

      return manager.getRepository(Order).save(order);
    });
  }

  private isKlarnaConfigurationError(error: any) {
    const message = `${error?.message || ''} ${error?.raw?.message || ''}`.toLowerCase();
    return message.includes('klarna')
      || (message.includes('payment method') && (message.includes('enabled') || message.includes('available')));
  }

  async previewDoorSale(
    user: any,
    eventId: string,
    amount: number,
    quantity = 1,
    sectionId?: string,
    _paymentMethod?: 'tap' | 'qr' | 'link',
  ) {
    const event = await this.ensureCanSellAtDoor(user, eventId);
    const section = sectionId ? await this.sectionRepo.findOne({ where: { id: sectionId, eventId } }) : null;
    if (sectionId && !section) throw new NotFoundException('Section not found');
    const invoice = this.calculateDoorSaleFees(event, amount, quantity, section);
    return {
      ...invoice,
      section: section ? { id: section.id, name: section.name, type: section.sectionType } : null,
      event: {
        id: event.id,
        title: event.title,
        venueName: event.venueName,
        eventDate: event.eventDate,
        currency: event.currency || 'USD',
      },
    };
  }

  async createDoorSaleCheckout(
    user: any,
    eventId: string,
    amount: number,
    quantity = 1,
    sectionId?: string,
    buyerEmail?: string,
    buyerName?: string,
  ) {
    const event = await this.ensureCanSellAtDoor(user, eventId);
    const section = sectionId ? await this.sectionRepo.findOne({ where: { id: sectionId, eventId } }) : null;
    if (sectionId && !section) throw new NotFoundException('Section not found');
    const invoice = this.calculateDoorSaleFees(event, amount, quantity, section);

    const checkoutBuyerEmail = buyerEmail?.trim();
    const checkoutBuyerName = buyerName?.trim();
    if (checkoutBuyerEmail) {
      if (!isValidEmailFormat(checkoutBuyerEmail)) {
        throw new BadRequestException('El correo no es válido. Revísalo antes de pagar.');
      }
      const suggestion = suggestEmailFix(checkoutBuyerEmail);
      if (suggestion) throw new BadRequestException(`Revisa tu correo: ¿quisiste decir ${suggestion}?`);
    }

    const seatsInfo = Array.from({ length: invoice.quantity }, (_, index) => ({
      seatId: '',
      sectionId: section?.id || null,
      sectionName: section?.name || 'Entrada en puerta',
      sectionType: section?.sectionType || 'general',
      rowLabel: 'GA',
      seatNumber: index + 1,
      price: invoice.unitPrice,
    }));

    const order = await this.orderRepo.save(this.orderRepo.create({
      userId: user.id,
      eventId,
      subtotal: invoice.baseTotal,
      lpFee: invoice.lpFee,
      processingFee: invoice.processingFee,
      total: invoice.total,
      status: OrderStatus.PENDING,
      ticketCount: invoice.quantity,
      seatsData: JSON.stringify(seatsInfo),
    }));
    await this.invalidateUserPurchasesCache(user.id);

    const appUrl = this.getPublicAppUrl();
    const currency = (event.currency || 'USD').toLowerCase();
    const saleName = section?.name || 'Entrada en puerta';
    const eventImages = this.getStripeCheckoutEventImages(event);
    const productDescription = [
      `${invoice.quantity} entrada(s) · Venta en puerta`,
      event.venueName,
      event.eventDate ? new Date(event.eventDate).toLocaleString('es-US', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      }) : null,
    ].filter(Boolean).join(' · ');

    const session = await this.stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      ...(checkoutBuyerEmail ? { customer_email: checkoutBuyerEmail } : {}),
      locale: 'es',
      submit_type: 'pay',
      branding_settings: {
        display_name: 'LPTicket',
        background_color: '#050B12',
        button_color: '#FF6B00',
        border_style: 'rounded',
        font_family: 'inter',
      },
      custom_text: {
        submit: {
          message: 'Pago seguro procesado por Stripe. LPTicket emitirá la entrada al confirmarse el pago.',
        },
      },
      line_items: [
        {
          price_data: {
            currency,
            product_data: {
              name: `${saleName} - ${event.title}`,
              description: productDescription,
              ...(eventImages.length ? { images: eventImages } : {}),
            },
            unit_amount: Math.round(invoice.baseTotal * 100),
          },
          quantity: 1,
        },
        ...(invoice.lpFee > 0 ? [{
          price_data: { currency, product_data: { name: 'Cargo por servicio LPTicket' }, unit_amount: Math.round(invoice.lpFee * 100) },
          quantity: 1,
        }] : []),
        ...(invoice.processingFee > 0 ? [{
          price_data: { currency, product_data: { name: 'Tarifa de procesamiento' }, unit_amount: Math.round(invoice.processingFee * 100) },
          quantity: 1,
        }] : []),
      ],
      mode: 'payment',
      expires_at: Math.floor(Date.now() / 1000) + (45 * 60),
      success_url: `${appUrl.replace(/\/$/, '')}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${appUrl.replace(/\/$/, '')}/checkout/cancel`,
      payment_intent_data: {
        description: `LPTicket · ${saleName} · ${event.title}`,
      },
      metadata: {
        orderId: order.id,
        userId: user.id,
        eventId,
        buyerEmail: checkoutBuyerEmail || '',
        buyerName: checkoutBuyerName || '',
        source: 'door_sale',
      },
    });

    await this.orderRepo.update(order.id, { stripeSessionId: session.id });
    const qrData = await QRCode.toDataURL(session.url);
    return {
      sessionId: session.id,
      url: session.url,
      qrData,
      invoice,
      event: {
        id: event.id,
        title: event.title,
        venueName: event.venueName,
        eventDate: event.eventDate,
        currency: event.currency || 'USD',
      },
      section: section ? { id: section.id, name: section.name, type: section.sectionType } : null,
    };
  }

  async createTerminalConnectionToken(user: any) {
    if (!user?.id) throw new ForbiddenException('Authentication required');
    if (!this.stripe) throw new BadRequestException('Stripe not configured');
    const token = await this.stripe.terminal.connectionTokens.create();
    return { secret: token.secret };
  }

  private async getTerminalLocationId() {
    const configured = this.configService.get('STRIPE_TERMINAL_LOCATION_ID');
    if (configured) return configured;
    if (!this.stripe) throw new BadRequestException('Stripe not configured');
    const locations = await this.stripe.terminal.locations.list({ limit: 1 });
    const locationId = locations?.data?.[0]?.id;
    if (!locationId) {
      throw new BadRequestException('Configura STRIPE_TERMINAL_LOCATION_ID en Stripe/Railway antes de usar Tap to Pay.');
    }
    return locationId;
  }

  async getDoorSaleTapToPayConfig(user: any, eventId: string) {
    await this.ensureCanSellAtDoor(user, eventId);
    return { locationId: await this.getTerminalLocationId() };
  }

  async createDoorSaleTapToPayIntent(
    user: any,
    eventId: string,
    amount: number,
    quantity = 1,
    buyerEmail?: string,
    buyerName?: string,
    requestId?: string,
  ) {
    if (!this.stripe) throw new BadRequestException('Stripe not configured');
    if (requestId && !isUUID(requestId)) throw new BadRequestException('La solicitud de cobro no es válida.');
    const event = await this.ensureCanSellAtDoor(user, eventId);
    let invoice = this.calculateDoorSaleFees(event, amount, quantity, null);
    const checkoutBuyerEmail = buyerEmail?.trim();
    const checkoutBuyerName = buyerName?.trim();

    // Contact delivery is optional and happens only after Stripe confirms the
    // in-person payment. Legacy builds may still send an email here, so validate
    // it when present without making it a requirement for charging.
    if (checkoutBuyerEmail && !isValidEmailFormat(checkoutBuyerEmail)) {
      throw new BadRequestException('Ingresa un correo válido para enviar el recibo y las entradas al cliente.');
    }
    const suggestion = checkoutBuyerEmail ? suggestEmailFix(checkoutBuyerEmail) : null;
    if (suggestion) throw new BadRequestException(`Revisa el correo del cliente: ¿quisiste decir ${suggestion}?`);
    const seatsInfo = Array.from({ length: invoice.quantity }, (_, index) => ({
      seatId: '',
      sectionId: null,
      sectionName: 'Entrada en puerta',
      sectionType: 'general',
      rowLabel: 'GA',
      seatNumber: index + 1,
      price: invoice.unitPrice,
      ...(requestId && index === 0 ? {
        tapRequestId: requestId,
        tapRequest: {
          quantity: Number(quantity),
          currency: (event.currency || 'USD').toLowerCase(),
          eventTitle: event.title,
          buyerEmail: checkoutBuyerEmail || '',
          buyerName: checkoutBuyerName || '',
        },
      } : {}),
    }));

    const orderData = {
      userId: user.id,
      eventId,
      subtotal: invoice.baseTotal,
      lpFee: invoice.lpFee,
      processingFee: invoice.processingFee,
      total: invoice.total,
      status: OrderStatus.PENDING,
      ticketCount: invoice.quantity,
      seatsData: JSON.stringify(seatsInfo),
      salesChannel: DOOR_SALE_TAP_TO_PAY_CHANNEL,
    };
    // Persist one order before contacting Stripe. The short event lock also
    // serializes a retry arriving while the original mobile request is running.
    const order = requestId ? await this.orderRepo.manager.transaction(async manager => {
      await manager.getRepository(Event).createQueryBuilder('event').setLock('pessimistic_write')
        .where('event.id = :eventId', { eventId }).getOne();
      const orders = manager.getRepository(Order);
      const existing = await orders.createQueryBuilder('order')
        .where('order.eventId = :eventId', { eventId })
        .andWhere('order.userId = :userId', { userId: user.id })
        .andWhere('order.salesChannel = :channel', { channel: DOOR_SALE_TAP_TO_PAY_CHANNEL })
        .andWhere('order.seatsData LIKE :requestId', { requestId: `%"tapRequestId":"${requestId}"%` })
        .getOne();
      if (existing) {
        const first = JSON.parse(existing.seatsData || '[]')[0];
        if (Number(first?.price) !== invoice.unitPrice
          || Number(first?.tapRequest?.quantity ?? existing.ticketCount) !== Number(quantity)) {
          throw new BadRequestException('Esta solicitud ya corresponde a otro monto o cantidad.');
        }
        return existing;
      }
      return orders.save(orders.create(orderData));
    }) : await this.orderRepo.save(this.orderRepo.create(orderData));
    await this.invalidateUserPurchasesCache(user.id);

    const first = JSON.parse(order.seatsData || '[]')[0];
    const snapshot = first?.tapRequest;
    invoice = {
      unitPrice: Number(first.price), quantity: order.ticketCount,
      baseTotal: Number(order.subtotal), lpFee: Number(order.lpFee),
      processingFee: Number(order.processingFee), total: Number(order.total),
    };
    const currency = snapshot?.currency || (event.currency || 'USD').toLowerCase();
    const paymentIntent = order.stripePaymentIntent
      ? await this.stripe.paymentIntents.retrieve(order.stripePaymentIntent)
      : await this.stripe.paymentIntents.create({
      amount: Math.round(Number(order.total) * 100),
      currency,
      payment_method_types: ['card_present'],
      capture_method: 'automatic',
      description: `LPTicket - ${snapshot?.eventTitle || event.title} · Entrada en puerta`,
      metadata: {
        orderId: order.id,
        userId: user.id,
        eventId,
        buyerEmail: snapshot?.buyerEmail ?? checkoutBuyerEmail ?? '',
        buyerName: snapshot?.buyerName ?? checkoutBuyerName ?? '',
        source: 'door_sale_tap_to_pay',
      },
    }, { idempotencyKey: `door-intent-${order.id}` });

    await this.orderRepo.update(order.id, { stripePaymentIntent: paymentIntent.id });
    return {
      orderId: order.id,
      paymentIntentId: paymentIntent.id,
      clientSecret: paymentIntent.client_secret,
      invoice,
      event: {
        id: event.id,
        title: event.title,
        venueName: event.venueName,
        eventDate: event.eventDate,
        currency: currency.toUpperCase(),
      },
    };
  }

  async completeDoorSaleTapToPay(user: any, orderId: string, paymentIntentId: string, options?: { returnPending?: boolean; cancel?: boolean }) {
    const startedAt = Date.now();
    if (!this.stripe) throw new BadRequestException('Stripe not configured');
    const order = await this.orderRepo.findOne({ where: { id: orderId }, relations: ['event'] });
    if (!order) throw new NotFoundException('Order not found');
    if (user.role !== UserRole.ADMIN && order.event.organizerId !== user.id) {
      const access = await this.scannerAccessRepo.findOne({
        where: { eventId: order.eventId, userId: user.id, status: ScannerAccessStatus.APPROVED },
      });
      if (!access) {
        throw new ForbiddenException('You do not have permission to complete this order');
      }
    }
    if (user.role !== UserRole.ADMIN && order.event.organizerId !== user.id && order.userId !== user.id) {
      throw new ForbiddenException('You do not have permission to complete this order');
    }
    if (order.salesChannel !== DOOR_SALE_TAP_TO_PAY_CHANNEL) {
      throw new BadRequestException('Esta orden no es una venta Tap to Pay.');
    }
    if (order.stripePaymentIntent !== paymentIntentId) {
      throw new BadRequestException('PaymentIntent does not match this order');
    }

    let paymentIntent = await this.stripe.paymentIntents.retrieve(paymentIntentId);
    const stripeConfirmedAt = Date.now();
    if (paymentIntent.metadata?.orderId !== orderId) {
      throw new BadRequestException('PaymentIntent metadata does not match this order');
    }
    const expectedCurrency = JSON.parse(order.seatsData || '[]')[0]?.tapRequest?.currency
      || (order.event.currency || 'USD').toLowerCase();
    if (paymentIntent.amount !== Math.round(Number(order.total) * 100)
      || paymentIntent.currency !== expectedCurrency
      || paymentIntent.metadata?.eventId !== order.eventId
      || paymentIntent.metadata?.source !== DOOR_SALE_TAP_TO_PAY_CHANNEL) {
      throw new BadRequestException('El pago no coincide con la venta presencial.');
    }
    if (options?.cancel && ['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(paymentIntent.status)) {
      try {
        paymentIntent = await this.stripe.paymentIntents.cancel(paymentIntentId);
      } catch {
        // It may have succeeded while cancellation was in flight. Recheck, never
        // tell the operator to charge again on a failed cancellation request.
        paymentIntent = await this.stripe.paymentIntents.retrieve(paymentIntentId);
      }
    }
    if (paymentIntent.status === 'requires_capture') {
      paymentIntent = await this.stripe.paymentIntents.capture(paymentIntentId, {},
        { idempotencyKey: `door-capture-${orderId}` });
    }
    if (paymentIntent.status !== 'succeeded') {
      if (!options?.returnPending) {
        throw new BadRequestException('Pago pendiente de confirmación. No permitas el ingreso todavía.');
      }
      if (paymentIntent.status === 'canceled') {
        await this.orderRepo.update(
          { id: orderId, stripePaymentIntent: paymentIntentId, status: OrderStatus.PENDING },
          { status: OrderStatus.CANCELLED },
        );
        await this.invalidateUserPurchasesCache(order.userId);
      }
      const retryAllowed = ['requires_payment_method', 'requires_confirmation'].includes(paymentIntent.status);
      return {
        success: false, orderId, paymentStatus: paymentIntent.status,
        retryAllowed, cancelled: paymentIntent.status === 'canceled',
        clientSecret: retryAllowed ? paymentIntent.client_secret : undefined,
        message: paymentIntent.status === 'canceled'
          ? 'Cobro cancelado. No se permite el ingreso.'
          : retryAllowed ? 'Pago no confirmado. Reintenta esta misma compra o cancélala.'
          : 'Pago pendiente de confirmación. No permitas el ingreso ni vuelvas a cobrar.',
      };
    }

    const tickets = await this.finalizePaidOrder(
      orderId,
      paymentIntentId,
      paymentIntent.metadata?.buyerEmail || undefined,
      paymentIntent.metadata?.buyerName || undefined,
    );
    if (tickets.length !== order.ticketCount || !tickets.length) {
      throw new BadRequestException('Pago confirmado; entradas pendientes. Verifica esta misma compra sin volver a cobrar.');
    }
    const fulfilledAt = Date.now();
    console.log('[TapToPay] completion timing', {
      stripeConfirmationMs: stripeConfirmedAt - startedAt,
      ticketFulfillmentMs: fulfilledAt - stripeConfirmedAt,
      totalMs: fulfilledAt - startedAt,
      ticketCount: tickets.length,
    });
    return {
      success: true,
      paymentStatus: 'succeeded',
      orderId,
      ticketCount: tickets.length,
    };
  }

  private async finalizePaidOrder(
    orderId: string,
    stripePaymentIntent?: string,
    buyerEmail?: string,
    buyerName?: string,
  ) {
    // Stripe can confirm the same payment through the device, webhook and
    // recovery job. Locking the order serializes those paths and guarantees one
    // ticket set for one paid order.
    const fulfillment = await this.orderRepo.manager.transaction(async (manager) => {
      const orderRepo = manager.getRepository(Order);
      const ticketRepo = manager.getRepository(Ticket);
      const seatRepo = manager.getRepository(Seat);
      const order = await orderRepo
        .createQueryBuilder('order')
        .setLock('pessimistic_write')
        .where('order.id = :orderId', { orderId })
        .getOne();
      if (!order) return { order: null, tickets: [] as Ticket[], created: false };

      const existingTickets = await ticketRepo.find({ where: { orderId } });
      if (existingTickets.length > 0) {
        return { order, tickets: existingTickets, created: false };
      }
      if (order.status !== OrderStatus.PENDING && order.status !== OrderStatus.PAID) {
        return { order, tickets: [] as Ticket[], created: false };
      }

      await orderRepo.update(orderId, {
        status: OrderStatus.PAID,
        stripePaymentIntent: stripePaymentIntent || order.stripePaymentIntent,
        paidAt: order.paidAt || new Date(),
      });

      const seatsInfo = JSON.parse(order.seatsData || '[]');
      // A Tap to Pay sale happens with the buyer physically at the entrance.
      // Once Stripe has confirmed the payment, those tickets already represent
      // admitted guests and must count as scanned. Checkout/QR/online sales stay
      // active until staff validates them at the gate.
      const initialTicketStatus = order.salesChannel === DOOR_SALE_TAP_TO_PAY_CHANNEL
        ? TicketStatus.USED
        : TicketStatus.ACTIVE;
      const createdTickets: Ticket[] = [];
      for (const seatInfo of seatsInfo) {
        const ticketCode = nanoid(12).toUpperCase();
        const qrData = await QRCode.toDataURL(`${this.getPublicAppUrl()}/verify/${ticketCode}`);

        let validSeatId: string | null = seatInfo.seatId || null;
        if (validSeatId) {
          const seatExists = await seatRepo.findOne({ where: { id: validSeatId }, select: ['id'] });
          if (!seatExists) validSeatId = null;
        }

        const savedTicket = await ticketRepo.save(ticketRepo.create({
          ticketCode,
          orderId,
          eventId: order.eventId,
          userId: order.userId,
          seatId: validSeatId,
          sectionId: seatInfo.sectionId,
          sectionName: seatInfo.sectionName,
          rowLabel: seatInfo.rowLabel,
          seatNumber: seatInfo.seatNumber,
          qrData,
          price: seatInfo.price,
          status: initialTicketStatus,
          ...(initialTicketStatus === TicketStatus.USED ? {
            usedAt: new Date(), usedBy: order.userId, admissionMethod: 'tap_to_pay' as const,
          } : {}),
        }));
        createdTickets.push(savedTicket);

        if (validSeatId) {
          await seatRepo.update(validSeatId, {
            status: SeatStatus.SOLD,
            lockedBy: null as any,
            lockExpiresAt: null as any,
          });
        }
      }
      return { order, tickets: createdTickets, created: true };
    });

    const order = fulfillment.order;
    const createdTickets = fulfillment.tickets;
    if (!order || !fulfillment.created) return createdTickets;
    const isTapToPay = order.salesChannel === DOOR_SALE_TAP_TO_PAY_CHANNEL;

    const afterPayment = async () => {
      await this.invalidateUserPurchasesCache(order.userId);

      // Persist the real Stripe payment method after a successful payment
      const finalPaymentIntent = stripePaymentIntent || order.stripePaymentIntent;
      if (this.stripe && finalPaymentIntent && order.userId) {
        try {
          const pi = await this.stripe.paymentIntents.retrieve(finalPaymentIntent, { expand: ['payment_method'] });
          const pm = pi.payment_method;
          if (pm && typeof pm === 'object' && pm.card) {
            const existing = await this.paymentMethodRepo.findOne({ where: { providerId: pm.id } });
            if (!existing) {
              const count = await this.paymentMethodRepo.count({ where: { userId: order.userId } });
              await this.paymentMethodRepo.save(this.paymentMethodRepo.create({
                userId: order.userId,
                type: PaymentMethodType.CREDIT_CARD,
                brand: pm.card.brand || 'card',
                last4: pm.card.last4 || '****',
                providerId: pm.id,
                isDefault: count === 0,
              }));
            }
          }
        } catch { /* non-critical */ }
      }

      try {
        const fullOrder = await this.orderRepo.findOne({
          where: { id: orderId },
          relations: ['user', 'event', 'event.organizer'],
        });
        if (fullOrder && fullOrder.user && createdTickets.length > 0) {
          // Invalidate organizer caches so their panel reflects the new sale immediately.
          const organizerId = fullOrder.event?.organizerId;
          if (organizerId) {
            await Promise.all([
              this.cache.del(`organizer:events:${organizerId}`),
              this.cache.del(`organizer:stats:${organizerId}`),
            ]);
          }
          const buyerRecipient = buyerEmail?.trim();
          const operationalRecipient = String(this.configService.get('TICKET_ARCHIVE_EMAIL') || '').trim()
            || 'info@lpticket.com';
          const emailRecipient = buyerRecipient
            || (isTapToPay ? operationalRecipient : fullOrder.user.email);
          if (emailRecipient) {
            const delivery = await this.claimTicketEmailDelivery(fullOrder.id, emailRecipient, 'payment');
            if (delivery.claimed) {
              try {
                await this.mailService.sendTicketEmail(
                  emailRecipient,
                  buyerName || fullOrder.user.firstName,
                  fullOrder.event.title,
                  createdTickets,
                  {
                    venueName: fullOrder.event.venueName,
                    venueAddress: fullOrder.event.venueAddress,
                    eventDate: fullOrder.event.eventDate?.toString(),
                    eventTimezone: fullOrder.event.eventTimezone,
                    currency: fullOrder.event.currency || 'USD',
                    subtotal: Number(fullOrder.subtotal || 0),
                    lpFee: Number(fullOrder.lpFee || 0),
                    processingFee: Number(fullOrder.processingFee || 0),
                    total: Number(fullOrder.total || 0),
                    organizerEmail: fullOrder.event.organizer?.email || null,
                  },
                  {
                    includeOperationalCopies: Boolean(buyerRecipient),
                    ...(isTapToPay && !buyerRecipient ? { includeOrganizerCopy: true } : {}),
                  },
                );
                await this.completeTicketEmailDelivery(fullOrder.id, delivery.attemptId, 'sent');
              } catch (error: any) {
                await this.completeTicketEmailDelivery(
                  fullOrder.id,
                  delivery.attemptId,
                  'failed',
                  error?.message || 'Email delivery failed',
                );
                throw error;
              }
            }
          }
        }
      } catch (err) {
        console.error('Error in post-payment email:', err);
      }
    };
    if (isTapToPay) {
      void afterPayment().catch(() => console.error('Tap to Pay post-payment tasks failed'));
    } else {
      await afterPayment();
    }

    return createdTickets;
  }

  private maskDeliveryRecipient(channel: 'sms' | 'email', recipient: string) {
    const clean = recipient.trim();
    if (channel === 'sms') {
      const digits = clean.replace(/\D/g, '');
      return digits.length >= 4 ? `***${digits.slice(-4)}` : '***';
    }
    const [local, domain] = clean.split('@');
    if (!domain) return '***';
    return `${local.slice(0, 1)}***@${domain}`;
  }

  private deliveryRecipientKey(channel: 'sms' | 'email', recipient: string) {
    return createHash('sha256').update(`${channel}:${recipient.trim().toLowerCase()}`).digest('hex').slice(0, 20);
  }

  /**
   * Atomically reserves one ticket-email delivery for an order and recipient.
   * The row lock prevents repeated buttons, webhook retries or concurrent app
   * instances from sending the same ticket bundle more than once.
   */
  private async claimTicketEmailDelivery(
    orderId: string,
    recipient: string,
    source: 'payment' | 'manual',
  ): Promise<{ claimed: boolean; attemptId: string }> {
    return this.orderRepo.manager.transaction(async (manager) => {
      const orderRepo = manager.getRepository(Order);
      const order = await orderRepo
        .createQueryBuilder('order')
        .setLock('pessimistic_write')
        .where('order.id = :orderId', { orderId })
        .getOne();
      if (!order) throw new NotFoundException('Pedido no encontrado');

      let history: any[] = [];
      try { history = JSON.parse(order.ticketDeliveryLog || '[]'); } catch {}
      const recipientKey = this.deliveryRecipientKey('email', recipient);
      const recentDuplicate = history.some((entry) =>
        entry?.channel === 'email'
        && entry?.recipientKey === recipientKey
        && (entry?.status === 'pending' || entry?.status === 'sent')
        && Date.now() - new Date(entry.at).getTime() < TICKET_EMAIL_DEDUPE_WINDOW_MS,
      );
      if (recentDuplicate) return { claimed: false, attemptId: '' };

      const attemptId = nanoid(16);
      history.push({
        attemptId,
        channel: 'email',
        source,
        recipient: this.maskDeliveryRecipient('email', recipient),
        recipientKey,
        status: 'pending',
        at: new Date().toISOString(),
      });
      await orderRepo.update(orderId, { ticketDeliveryLog: JSON.stringify(history.slice(-20)) });
      return { claimed: true, attemptId };
    });
  }

  private async completeTicketEmailDelivery(
    orderId: string,
    attemptId: string,
    status: 'sent' | 'failed',
    detail?: string,
  ) {
    if (!attemptId) return;
    await this.orderRepo.manager.transaction(async (manager) => {
      const orderRepo = manager.getRepository(Order);
      const order = await orderRepo
        .createQueryBuilder('order')
        .setLock('pessimistic_write')
        .where('order.id = :orderId', { orderId })
        .getOne();
      if (!order) return;

      let history: any[] = [];
      try { history = JSON.parse(order.ticketDeliveryLog || '[]'); } catch {}
      const delivery = history.find((entry) => entry?.attemptId === attemptId);
      if (!delivery) return;
      delivery.status = status;
      delivery.completedAt = new Date().toISOString();
      if (detail) delivery.detail = detail.slice(0, 180);
      await orderRepo.update(orderId, { ticketDeliveryLog: JSON.stringify(history.slice(-20)) });
    });
  }

  private getGuestTicketSecret() {
    const secret = this.configService.get('TICKET_GUEST_LINK_SECRET') || this.configService.get('JWT_SECRET');
    if (!secret) throw new BadRequestException('La entrega segura de entradas no está configurada.');
    return String(secret);
  }

  private createGuestTicketAccess(ticket: Ticket, order: Order) {
    if (order.salesChannel !== DOOR_SALE_TAP_TO_PAY_CHANNEL) {
      throw new ForbiddenException('Esta entrada no admite acceso público.');
    }
    const eventTime = order.event?.eventDate ? new Date(order.event.eventDate).getTime() : 0;
    const minimumExpiry = Date.now() + 7 * 24 * 60 * 60 * 1000;
    const expiresAt = Math.floor(Math.max(minimumExpiry, eventTime + 48 * 60 * 60 * 1000) / 1000);
    const payload = `${ticket.ticketCode}:${order.id}:${expiresAt}`;
    const signature = createHmac('sha256', this.getGuestTicketSecret()).update(payload).digest('hex');
    return `v1.${expiresAt}.${signature}`;
  }

  private validateGuestTicketAccess(ticket: Ticket, access: string) {
    const order = (ticket as any).order as Order | undefined;
    if (!order || order.salesChannel !== DOOR_SALE_TAP_TO_PAY_CHANNEL) return false;
    const [version, rawExpiry, signature] = String(access || '').split('.');
    const expiresAt = Number(rawExpiry);
    if (version !== 'v1' || !Number.isInteger(expiresAt) || expiresAt <= Math.floor(Date.now() / 1000)) return false;
    if (!/^[a-f0-9]{64}$/i.test(signature || '')) return false;
    const payload = `${ticket.ticketCode}:${order.id}:${expiresAt}`;
    const expected = createHmac('sha256', this.getGuestTicketSecret()).update(payload).digest('hex');
    const actualBuffer = Buffer.from(signature, 'hex');
    const expectedBuffer = Buffer.from(expected, 'hex');
    return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
  }

  private async recordTicketDelivery(
    order: Order,
    entry: { channel: 'sms' | 'email'; recipient: string; status: 'sent' | 'failed'; detail?: string },
  ) {
    let history: any[] = [];
    try { history = JSON.parse(order.ticketDeliveryLog || '[]'); } catch {}
    history.push({
      channel: entry.channel,
      recipient: this.maskDeliveryRecipient(entry.channel, entry.recipient),
      recipientKey: this.deliveryRecipientKey(entry.channel, entry.recipient),
      status: entry.status,
      detail: entry.detail?.slice(0, 180),
      at: new Date().toISOString(),
    });
    await this.orderRepo.update(order.id, { ticketDeliveryLog: JSON.stringify(history.slice(-20)) });
  }

  async sendDoorSaleTicketDelivery(
    user: any,
    orderId: string,
    channel: 'sms' | 'email',
    rawRecipient: string,
    customerName?: string,
  ) {
    if (channel !== 'sms' && channel !== 'email') throw new BadRequestException('Canal de entrega inválido.');
    const recipient = rawRecipient?.trim();
    if (!recipient) throw new BadRequestException('Ingresa el teléfono o correo del cliente.');

    const order = await this.orderRepo.findOne({ where: { id: orderId }, relations: ['event', 'event.organizer', 'user'] });
    if (!order) throw new NotFoundException('Orden no encontrada.');
    await this.ensureCanSellAtDoor(user, order.eventId);
    if (order.status !== OrderStatus.PAID) throw new BadRequestException('El pago todavía no está confirmado.');
    if (order.salesChannel !== DOOR_SALE_TAP_TO_PAY_CHANNEL) {
      throw new BadRequestException('La entrega pública solo está disponible para ventas con Tap to Pay.');
    }
    const tickets = await this.ticketRepo.find({ where: { orderId }, order: { createdAt: 'ASC' } });
    if (tickets.length === 0) throw new BadRequestException('Las entradas todavía no están disponibles.');

    const maskedRecipient = this.maskDeliveryRecipient(channel, recipient);
    const recipientKey = this.deliveryRecipientKey(channel, recipient);
    try {
      const history: any[] = JSON.parse(order.ticketDeliveryLog || '[]');
      const recentDuplicate = history.some((entry) =>
        entry?.channel === channel
        && entry?.recipientKey === recipientKey
        && entry?.status === 'sent'
        && Date.now() - new Date(entry.at).getTime() < 90_000,
      );
      if (recentDuplicate) {
        return { success: true, channel, recipient: maskedRecipient, alreadySent: true };
      }
    } catch {}

    try {
      if (channel === 'sms') {
        const links = tickets.map((ticket) => {
          const access = this.createGuestTicketAccess(ticket, order);
          return `${this.getPublicAppUrl()}/verify/${ticket.ticketCode}?access=${encodeURIComponent(access)}`;
        }).join('\n');
        const countLabel = tickets.length === 1 ? 'Tu entrada' : `Tus ${tickets.length} entradas`;
        await this.marketingService.sendTransactionalSms(
          recipient,
          `LPTicket: ${countLabel} para ${order.event.title}. ${links}`,
        );
      } else {
        if (!isValidEmailFormat(recipient)) throw new BadRequestException('Ingresa un correo electrónico válido.');
        const suggestion = suggestEmailFix(recipient);
        if (suggestion) throw new BadRequestException(`Revisa el correo: ¿quisiste decir ${suggestion}?`);
        const guestTickets = tickets.map((ticket) => Object.assign(ticket, {
          guestAccess: this.createGuestTicketAccess(ticket, order),
        }));
        await this.mailService.sendTicketEmail(
          recipient,
          customerName?.trim() || 'Cliente',
          order.event.title,
          guestTickets,
          {
            venueName: order.event.venueName,
            venueAddress: order.event.venueAddress,
            eventDate: order.event.eventDate?.toString(),
            eventTimezone: order.event.eventTimezone,
            currency: order.event.currency || 'USD',
            subtotal: Number(order.subtotal || 0),
            lpFee: Number(order.lpFee || 0),
            processingFee: Number(order.processingFee || 0),
            total: Number(order.total || 0),
            organizerEmail: order.event.organizer?.email || null,
          },
          { includeOperationalCopies: false },
        );
      }
      await this.recordTicketDelivery(order, { channel, recipient, status: 'sent' });
      return { success: true, channel, recipient: maskedRecipient, alreadySent: false };
    } catch (error: any) {
      await this.recordTicketDelivery(order, {
        channel,
        recipient,
        status: 'failed',
        detail: error?.message || 'Delivery failed',
      });
      if (error instanceof BadRequestException) throw error;
      throw new BadRequestException(channel === 'sms'
        ? 'No se pudo enviar el SMS. Verifica el número e inténtalo otra vez.'
        : 'No se pudo enviar el correo. Verifica la dirección e inténtalo otra vez.');
    }
  }

  /** Zero-price registrations use existing orders/tickets, never Stripe. */
  async registerFreeTickets(userId: string, dto: FreeRegistrationDto) {
    if (!isUUID(dto.requestId)) throw new BadRequestException('La solicitud de registro no es válida.');
    const seatIds = dto.seatIds || [];
    this.assertSeatIds(seatIds);
    const quantity = seatIds.length || dto.quantity || 0;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100
      || new Set(seatIds).size !== seatIds.length
      || (seatIds.length > 0 && (dto.sectionId || dto.quantity))
      || (seatIds.length === 0 && !dto.sectionId)) {
      throw new BadRequestException('Selecciona las entradas o una sección y una cantidad válida.');
    }
    const email = dto.buyerEmail.trim();
    const name = dto.buyerName.trim();
    if (!name || !isValidEmailFormat(email)) throw new BadRequestException('Revisa tu nombre y correo.');
    const suggestion = suggestEmailFix(email);
    if (suggestion) throw new BadRequestException(`Revisa tu correo: ¿quisiste decir ${suggestion}?`);

    const result = await this.orderRepo.manager.transaction(async (manager) => {
      const events = manager.getRepository(Event);
      const orders = manager.getRepository(Order);
      const sections = manager.getRepository(VenueSection);
      const seatsRepo = manager.getRepository(Seat);
      const ticketsRepo = manager.getRepository(Ticket);
      // Serialize registrations for this event, including retries with the same request ID.
      const event = await events.createQueryBuilder('event').setLock('pessimistic_write')
        .where('event.id = :eventId', { eventId: dto.eventId }).getOne();
      if (!event) throw new NotFoundException('Evento no encontrado.');
      const duplicate = await orders.createQueryBuilder('order')
        .where('order.eventId = :eventId', { eventId: dto.eventId })
        .andWhere('order.userId = :userId', { userId })
        .andWhere('order.salesChannel = :channel', { channel: 'free_registration' })
        .andWhere('order.seatsData LIKE :requestId', { requestId: `%"registrationRequestId":"${dto.requestId}"%` })
        .getOne();
      if (duplicate) {
        if (duplicate.status !== OrderStatus.PAID) throw new BadRequestException('Este registro ya no está activo.');
        const previous = JSON.parse(duplicate.seatsData);
        const previousSeats = previous.map((item: any) => item.seatId).filter(Boolean).sort();
        const normalizedCode = dto.specialCode?.trim().toUpperCase().replace(/\s+/g, '') || null;
        if ((duplicate.referralCode || null) !== normalizedCode) throw new BadRequestException('La solicitud ya fue usada con otro código.');
        if (previous.length !== quantity || JSON.stringify(previousSeats) !== JSON.stringify([...seatIds].sort())
          || (!seatIds.length && previous[0]?.sectionId !== dto.sectionId)) {
          throw new BadRequestException('La solicitud ya fue usada para otras entradas.');
        }
        return { order: duplicate, event, tickets: [], seats: [], duplicate: true };
      }
      const end = event.eventEndDate ? new Date(event.eventEndDate).getTime()
        : new Date(event.eventDate).getTime() + 6 * 60 * 60 * 1000;
      if (event.status !== EventStatus.PUBLISHED || event.publicVisible === false || !Number.isFinite(end) || end <= Date.now()) {
        throw new BadRequestException('Este evento no está disponible para registro.');
      }
      this.assertMinimumTickets(event, quantity);
      if (quantity > (event.maxTicketsPerTransaction || 10)) {
        throw new BadRequestException(`Máximo ${event.maxTicketsPerTransaction || 10} entradas por solicitud.`);
      }

      let referral: EventReferral | null = null;
      if (dto.specialCode?.trim()) {
        const code = dto.specialCode.trim().toUpperCase().replace(/\s+/g, '');
        referral = await manager.getRepository(EventReferral).createQueryBuilder('referral')
          .setLock('pessimistic_write').where('referral.eventId = :eventId AND referral.code = :code', { eventId: dto.eventId, code }).getOne();
        if (!referral || !referral.isActive || Number(referral.discountPercent) !== 100) {
          throw new BadRequestException('Este código no permite entradas con 100% de descuento.');
        }
        await this.assertReferralUserQuota(manager, referral, userId, quantity);
        if (referral.maxTickets != null) {
          const usage = await orders.createQueryBuilder('existingOrder')
            .select('COALESCE(SUM(existingOrder.ticketCount), 0)', 'usedTickets')
            .where('existingOrder.eventId = :eventId', { eventId: dto.eventId })
            .andWhere('existingOrder.referralCode = :code', { code })
            .andWhere('existingOrder.status IN (:...statuses)', { statuses: [OrderStatus.PAID, OrderStatus.PENDING] }).getRawOne();
          const remaining = Math.max(0, referral.maxTickets - Number(usage?.usedTickets || 0));
          if (quantity > remaining) throw new BadRequestException(`El código ${code} solo admite ${referral.maxTickets} entradas. Quedan ${remaining} disponibles.`);
        }
      }

      const selectedSeats: Seat[] = [];
      const items: Array<{ seatId: string | null; sectionId: string; sectionName: string; rowLabel: string; seatNumber: number | null; price: number; registrationRequestId: string }> = [];
      if (!seatIds.length) {
        // Use the same section lock as courtesy issuance: concurrent requests cannot exceed capacity.
        const section = await sections.createQueryBuilder('section').setLock('pessimistic_write')
          .where('section.id = :sectionId', { sectionId: dto.sectionId })
          .andWhere('section.eventId = :eventId', { eventId: dto.eventId }).getOne();
        if (!section || section.sectionType !== 'standing' || (!referral && Number(section.price) !== 0)) {
          throw new BadRequestException('La sección seleccionada no es una entrada gratuita.');
        }
        const issued = await ticketsRepo.count({ where: { sectionId: section.id, status: In([TicketStatus.ACTIVE, TicketStatus.USED]) } });
        const capacity = Math.max(Number(section.capacity || 0), Number(section.rows || 0) * Number(section.seatsPerRow || 0));
        if (capacity <= 0 || issued + quantity > capacity) throw new BadRequestException(`No hay suficientes entradas. Quedan ${Math.max(0, capacity - issued)}.`);
        for (let index = 0; index < quantity; index++) items.push({ seatId: null, sectionId: section.id, sectionName: section.name, rowLabel: 'GA', seatNumber: null, price: 0, registrationRequestId: dto.requestId });
      } else {
        const seats = await seatsRepo.createQueryBuilder('seat').innerJoinAndSelect('seat.section', 'section')
          .where('seat.id IN (:...ids)', { ids: [...seatIds].sort() }).orderBy('seat.id', 'ASC')
          .setLock('pessimistic_write', undefined, ['seat', 'section']).getMany();
        if (seats.length !== seatIds.length) throw new BadRequestException('Uno o más asientos no existen.');
        for (const seat of seats) {
          if (seat.section.eventId !== dto.eventId || !['seated', 'table', 'vip'].includes(seat.section.sectionType)
            || (!referral && this.getSeatPrice(seat) !== 0)) throw new BadRequestException('Todas las entradas deben ser gratuitas y pertenecer a este evento.');
          let config: Record<string, any> = {};
          try { config = JSON.parse(seat.section.seatsConfig || '{}'); } catch { throw new BadRequestException('La configuración de asientos no es válida.'); }
          const key = seat.section.sectionType === 'table' ? `seat-${seat.seatNumber}` : `${seat.rowLabel}-${seat.seatNumber}`;
          const effectivePrice = config[key]?.price !== undefined && config[key]?.price !== null ? Number(config[key].price) : Number(seat.section.price);
          if (!referral && effectivePrice !== 0) throw new BadRequestException('La entrada seleccionada no es gratuita.');
          if (config[key]?.reserved || config[key]?.disabled || seat.status === SeatStatus.SOLD
            || (seat.status === SeatStatus.LOCKED && (!seat.lockExpiresAt || (new Date(seat.lockExpiresAt).getTime() > Date.now() && seat.lockedBy !== userId)))) {
            throw new BadRequestException('Uno o más asientos ya no están disponibles.');
          }
          if (seat.section.sectionType === 'table' && seat.section.tablePurchaseMode === 'whole') {
            const tableSeats = await seatsRepo.find({ where: { sectionId: seat.sectionId } });
            if (tableSeats.some(other => other.status !== SeatStatus.SOLD && !(other.status === SeatStatus.LOCKED && !other.lockExpiresAt) && !config[`seat-${other.seatNumber}`]?.reserved && !config[`seat-${other.seatNumber}`]?.disabled && !seatIds.includes(other.id))) {
              throw new BadRequestException('Selecciona todos los asientos disponibles de la mesa.');
            }
          }
          selectedSeats.push(seat);
          items.push({ seatId: seat.id, sectionId: seat.sectionId, sectionName: seat.section.name, rowLabel: seat.rowLabel, seatNumber: seat.seatNumber, price: 0, registrationRequestId: dto.requestId });
        }
      }
      const order = await orders.save(orders.create({ userId, eventId: dto.eventId, subtotal: 0, lpFee: 0, processingFee: 0, total: 0,
        status: OrderStatus.PAID, paidAt: new Date(), ticketCount: quantity, salesChannel: 'free_registration',
        referralCode: referral?.code || null,
        paymentMethodType: 'free', stripeFeeReconciliationStatus: STRIPE_FEE_RECONCILIATION_NOT_REQUIRED,
        seatsData: JSON.stringify(items) }));
      const tickets: Ticket[] = [];
      for (const item of items) {
        const ticketCode = nanoid(12).toUpperCase();
        const { registrationRequestId, ...ticketInfo } = item;
        tickets.push(await ticketsRepo.save(ticketsRepo.create({ ...ticketInfo, seatNumber: ticketInfo.seatNumber as any, ticketCode, orderId: order.id,
          eventId: dto.eventId, userId, status: TicketStatus.ACTIVE,
          qrData: await QRCode.toDataURL(`${this.getPublicAppUrl()}/verify/${ticketCode}`) })));
      }
      if (selectedSeats.length) await seatsRepo.update({ id: In(seatIds) }, { status: SeatStatus.SOLD, lockedBy: null as any, lockExpiresAt: null });
      return { order, event, tickets, seats: selectedSeats, duplicate: false };
    });
    // Ticket issuance remains successful even if a delivery/cache service is temporarily unavailable.
    await Promise.allSettled([this.invalidateUserPurchasesCache(userId), this.cache.del(`event:seatmap:${dto.eventId}`),
      this.cache.del(`organizer:stats:${result.event.organizerId}`)]);
    if (!result.duplicate) {
      try {
        await this.mailService.sendTicketEmail(email, name, result.event.title, result.tickets, {
          venueName: result.event.venueName, venueAddress: result.event.venueAddress,
          eventDate: result.event.eventDate?.toString(), eventTimezone: result.event.eventTimezone,
          currency: result.event.currency || 'USD', subtotal: 0, lpFee: 0, processingFee: 0, total: 0,
        }, { includeOperationalCopies: false });
      } catch { console.error('Free registration ticket email could not be delivered'); }
    }
    return { orderId: result.order.id, ticketCount: result.order.ticketCount, total: 0,
      url: `${this.getPublicAppUrl().replace(/\/$/, '')}/checkout/success?order_id=${result.order.id}` };
  }

  /**
   * Main entry point for creating a Stripe Checkout Session.
   * Handles:
   * 1. Seat/Standing availability validation
   * 2. Temporal seat locking (reservation)
   * 3. Fee & Total calculation (including Stripe backwards math)
   * 4. Order creation in PENDING state
   * 5. Stripe Session generation
   */
  async createCheckoutSession(
    userId: string,
    eventId: string,
    seatIds: string[],
    sectionId?: string,
    quantity?: number,
    rawSpecialCode?: string,
    buyerEmail?: string,
    buyerName?: string,
    requestedPaymentMethod?: 'card' | 'klarna',
    requestId?: string,
  ) {
    this.assertSeatIds(seatIds);
    const event = await this.eventRepo.findOne({ where: { id: eventId } });
    if (!event) throw new NotFoundException('Event not found');

    // Resolve an explicit payment choice before locking inventory. This keeps
    // the dedicated Klarna action honest and avoids locking seats for a method
    // that is disabled or unsupported for the event currency.
    const currency = (event.currency || 'USD').toLowerCase();
    const paymentMethodTypes = this.getWebCheckoutPaymentMethodTypes(currency, requestedPaymentMethod, event.klarnaEnabled !== false);

    // Validate special code if provided
    const purchaseCode = await this.resolvePurchaseCode(eventId, rawSpecialCode);
    if (purchaseCode.discountPercent === 100) {
      if (seatIds?.[0]?.startsWith('standing-')) {
        sectionId = sectionId || seatIds[0].slice('standing-'.length, 'standing-'.length + 36);
        quantity = quantity || seatIds.length;
        seatIds = [];
      }
      return this.registerFreeTickets(userId, {
        eventId, seatIds: seatIds.length ? seatIds : undefined, sectionId, quantity,
        specialCode: rawSpecialCode, requestId: requestId || randomUUID(),
        buyerEmail: buyerEmail || '', buyerName: buyerName || '',
      });
    }

    const maxLimit = event.maxTicketsPerTransaction || 10;
    if (seatIds && seatIds.length > maxLimit) {
      throw new BadRequestException(`No puedes seleccionar más de ${maxLimit} asientos por transacción.`);
    }
    if (quantity && quantity > maxLimit) {
      throw new BadRequestException(`No puedes comprar más de ${maxLimit} entradas por transacción.`);
    }

    let baseTotal = 0;
    let lineItems: any[] = [];
    const seatsInfo: {
      seatId: string;
      sectionId: string;
      sectionName: string;
      sectionType: string;
      rowLabel: string;
      seatNumber: number;
      price: number;
      section?: any;
    }[] = [];

    // Old App Store builds send fake standing-<sectionId>-<n>-<ts> IDs instead of sectionId+quantity.
    // Detect and reroute so we don't pass invalid UUIDs to Postgres.
    if (seatIds && seatIds.length > 0 && seatIds[0].startsWith('standing-')) {
      const extractedSectionId = seatIds[0].slice('standing-'.length, 'standing-'.length + 36);
      sectionId = sectionId || extractedSectionId;
      quantity = quantity || seatIds.length;
      seatIds = [];
    }

    if (new Set(seatIds).size !== seatIds.length) {
      throw new BadRequestException('Selecciona entradas diferentes.');
    }
    this.assertMinimumTickets(event, seatIds.length || quantity || 0);

    if (seatIds && seatIds.length > 0) {
      // Logic for Numbered/Seated events
      for (const seatId of seatIds) {
        const seat = await this.seatRepo.findOne({
          where: { id: seatId },
          relations: ['section'],
        });
        if (!seat) throw new NotFoundException('Seat not found');
        if (seat.section.eventId !== eventId) throw new BadRequestException('El asiento no pertenece a este evento.');
        if (seat.status === SeatStatus.SOLD) throw new BadRequestException('Seat already sold');

        // Enforcement of "Whole Table" purchase logic if applicable
        if (seat.section.sectionType === 'table' && seat.section.tablePurchaseMode === 'whole') {
          const tableSeats = await this.seatRepo.find({
            where: { sectionId: seat.sectionId },
          });
          const overrides = seat.section.seatsConfig ? JSON.parse(seat.section.seatsConfig) : {};
          const availableTableSeats = tableSeats.filter(s => {
            const key = `seat-${s.seatNumber}`;
            const isReserved = overrides[key]?.reserved || false;
            const isDisabled = overrides[key]?.disabled || false;
            if (isDisabled || isReserved) return false;
            if (s.status === SeatStatus.SOLD) return false;
            if (s.status === SeatStatus.LOCKED && s.lockedBy !== userId && s.lockExpiresAt && new Date() < s.lockExpiresAt) {
              return false;
            }
            return true;
          });
          const missingSeatIds = availableTableSeats.filter(s => !seatIds.includes(s.id));
          if (missingSeatIds.length > 0) {
            throw new BadRequestException(
              `The table "${seat.section.name}" must be purchased entirely. You must select all available seats.`
            );
          }
        }

        // Verify lock status
        if (
          seat.status === SeatStatus.LOCKED &&
          seat.lockedBy !== userId &&
          seat.lockExpiresAt &&
          new Date() < seat.lockExpiresAt
        ) {
          throw new BadRequestException('Seat reserved by another user');
        }

        // Extend seat lock for 31 minutes (30 min Stripe session + 1 min buffer)
        seat.status = SeatStatus.LOCKED;
        seat.lockedBy = userId;
        seat.lockExpiresAt = new Date(Date.now() + 31 * 60 * 1000); 
        await this.seatRepo.save(seat);

        const price = this.getSeatPrice(seat);
        baseTotal += price;
        seatsInfo.push({
          seatId: seat.id,
          sectionId: seat.sectionId,
          sectionName: seat.section.name,
          sectionType: seat.section.sectionType,
          rowLabel: seat.rowLabel,
          seatNumber: seat.seatNumber,
          price,
          section: seat.section,
        });
      }
    } else if (sectionId && quantity) {
      // Logic for Standing/General Admission events
      const section = await this.sectionRepo.findOne({ where: { id: sectionId } });
      if (!section) throw new NotFoundException('Section not found');
      if (section.eventId !== eventId) throw new BadRequestException('La sección no pertenece a este evento.');

      // Check capacity constraints
      if (section.capacity && section.capacity > 0) {
        const { In } = require('typeorm');
        const soldTicketsCount = await this.ticketRepo.count({
          where: {
            sectionId: section.id,
            status: In([TicketStatus.ACTIVE, TicketStatus.USED])
          }
        });
        
        if (soldTicketsCount + quantity > section.capacity) {
          throw new BadRequestException(`Capacity reached. Only ${section.capacity - soldTicketsCount} tickets available in this section.`);
        }
      }

      const price = Number(section.price);
      baseTotal = price * quantity;

      for (let i = 0; i < quantity; i++) {
        seatsInfo.push({
          seatId: '',
          sectionId: section.id,
          sectionName: section.name,
          sectionType: section.sectionType,
          rowLabel: 'GA',
          seatNumber: i + 1,
          price,
          section,
        });
      }
    }

    const discount = this.applyReferralDiscount(seatsInfo, purchaseCode.discountPercent);
    const feeSummary = this.calculateOrderFees(event, seatsInfo);
    baseTotal = feeSummary.baseTotal;
    const { lpFee, processingFee, total } = feeSummary;

    const cleanSeatsInfo = seatsInfo.map(({ section, ...rest }) => rest);

    // Prepare line items for Stripe UI
    lineItems = [
      {
        price_data: {
          currency,
          product_data: {
            name: event.title,
            description: seatsInfo.length > 0
              ? `${seatsInfo.length} ticket(s) — ${seatsInfo.map(s => `${s.sectionName} ${s.rowLabel}${s.seatNumber}`).join(', ')}`
              : `${quantity}x tickets`,
          },
          unit_amount: Math.round(baseTotal * 100),
        },
        quantity: 1,
      },
    ];

    if (lpFee > 0) {
      lineItems.push({
        price_data: {
          currency,
          product_data: { name: 'Cargo por servicio' },
          unit_amount: Math.round(lpFee * 100),
        },
        quantity: 1,
      });
    }

    if (processingFee > 0) {
      lineItems.push({
        price_data: {
          currency,
          product_data: { name: 'Tarifa de procesamiento' },
          unit_amount: Math.round(processingFee * 100),
        },
        quantity: 1,
      });
    }

    const checkoutBuyerEmail = buyerEmail?.trim();
    const checkoutBuyerName = buyerName?.trim();
    if (checkoutBuyerEmail) {
      if (!isValidEmailFormat(checkoutBuyerEmail)) {
        throw new BadRequestException('El correo no es válido. Revísalo antes de pagar.');
      }
      const suggestion = suggestEmailFix(checkoutBuyerEmail);
      if (suggestion) {
        throw new BadRequestException(`Revisa tu correo: ¿quisiste decir ${suggestion}?`);
      }
    }
    if (!this.stripe) throw new BadRequestException('Stripe no está configurado en el servidor.');

    // Persist order in DB, reserving referral capacity atomically when needed.
    const { discountPercent: _discountPercent, ...attribution } = purchaseCode;
    const order = this.orderRepo.create({
      userId,
      eventId,
      subtotal: baseTotal,
      lpFee,
      processingFee,
      total,
      status: OrderStatus.PENDING,
      ticketCount: cleanSeatsInfo.length,
      seatsData: JSON.stringify(cleanSeatsInfo),
      ...attribution,
      stripeFeeReconciliationStatus: paymentMethodTypes.includes('klarna')
        ? STRIPE_FEE_RECONCILIATION_PENDING
        : STRIPE_FEE_RECONCILIATION_NOT_REQUIRED,
    });
    const savedOrder = await this.saveCheckoutOrderWithReferralQuota(order);
    await this.invalidateUserPurchasesCache(userId);

    // Determine correct redirect URL based on environment
    const rawAppUrl = this.configService.get('APP_URL');
    const appUrl = rawAppUrl && !rawAppUrl.includes('localhost') 
      ? (rawAppUrl.startsWith('http') ? rawAppUrl : `https://${rawAppUrl}`)
      : 'https://ticketsystem-jzgf.onrender.com';

    // Attach Stripe customer so saved cards appear pre-selected in Checkout
    let stripeCustomerId: string | null;
    try {
      stripeCustomerId = await this.getOrCreateStripeCustomer(userId, checkoutBuyerEmail);
    } catch (error) {
      await this.cancelPendingCheckoutOrder(savedOrder.id);
      throw error;
    }

    const stripeMetadata = {
      orderId: savedOrder.id,
      userId,
      eventId,
      buyerEmail: checkoutBuyerEmail || '',
      buyerName: checkoutBuyerName || '',
      source: 'web_checkout',
      requestedPaymentMethod: requestedPaymentMethod || 'automatic',
    };
    const sessionParams = {
      payment_method_types: paymentMethodTypes,
      ...(stripeCustomerId
        ? { customer: stripeCustomerId }
        : checkoutBuyerEmail ? { customer_email: checkoutBuyerEmail } : {}),
      line_items: lineItems,
      mode: 'payment',
      expires_at: Math.floor(Date.now() / 1000) + (30 * 60),
      success_url: `${appUrl.replace(/\/$/, '')}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${appUrl.replace(/\/$/, '')}/checkout/cancel`,
      payment_intent_data: {
        metadata: stripeMetadata,
      },
      metadata: stripeMetadata,
    };

    let session: any;
    try {
      session = await this.stripe.checkout.sessions.create(sessionParams);
    } catch (stripeErr: any) {
      // A disabled/unsupported Klarna account must never break ordinary card sales.
      if (paymentMethodTypes.length > 1 && paymentMethodTypes.includes('klarna') && this.isKlarnaConfigurationError(stripeErr)) {
        console.warn('[Checkout] Klarna unavailable; retrying this session with card only.');
        try {
          session = await this.stripe.checkout.sessions.create({
            ...sessionParams,
            payment_method_types: ['card'],
          });
        } catch (fallbackError) {
          await this.cancelPendingCheckoutOrder(savedOrder.id);
          throw fallbackError;
        }
        await this.orderRepo.update(savedOrder.id, {
          stripeFeeReconciliationStatus: STRIPE_FEE_RECONCILIATION_NOT_REQUIRED,
        });
      } else {
        console.error('[Checkout] Stripe session creation failed:', stripeErr?.message, stripeErr?.type, JSON.stringify(stripeErr?.raw || {}));
        await this.cancelPendingCheckoutOrder(savedOrder.id);
        throw stripeErr;
      }
    }

    await this.orderRepo.update(savedOrder.id, { stripeSessionId: session.id });

    return {
      sessionId: session.id,
      url: session.url,
      invoice: {
        baseTotal,
        lpFee,
        processingFee,
        total,
        ...discount,
        seatsInfo: cleanSeatsInfo,
      },
    };
  }

  /**
   * Generates an invoice preview for display in the frontend wizard.
   * Identical logic to session creation but without database side-effects.
   */
  async previewInvoice(
    eventId: string,
    seatIds: string[],
    sectionId?: string,
    quantity?: number,
    rawSpecialCode?: string,
  ) {
    this.assertSeatIds(seatIds);
    const event = await this.eventRepo.findOne({ where: { id: eventId } });
    if (!event) throw new NotFoundException('Event not found');
    const purchaseCode = await this.resolvePurchaseCode(eventId, rawSpecialCode);

    const maxLimit = event.maxTicketsPerTransaction || 10;
    if (seatIds && seatIds.length > maxLimit) {
      throw new BadRequestException(`No puedes seleccionar más de ${maxLimit} asientos por transacción.`);
    }
    if (quantity && quantity > maxLimit) {
      throw new BadRequestException(`No puedes comprar más de ${maxLimit} entradas por transacción.`);
    }

    let baseTotal = 0;
    const seatsInfo: any[] = [];

    // App Store builds represent General Admission selections with temporary
    // standing-<sectionId>-<n>-<timestamp> identifiers. Checkout already
    // supports them; normalize them here too so its invoice preview matches.
    if (seatIds && seatIds.length > 0 && seatIds[0].startsWith('standing-')) {
      const extractedSectionId = seatIds[0].slice('standing-'.length, 'standing-'.length + 36);
      sectionId = sectionId || extractedSectionId;
      quantity = quantity || seatIds.length;
      seatIds = [];
    }

    if (new Set(seatIds).size !== seatIds.length) {
      throw new BadRequestException('Selecciona entradas diferentes.');
    }
    this.assertMinimumTickets(event, seatIds.length || quantity || 0);

    if (seatIds && seatIds.length > 0) {
      for (const seatId of seatIds) {
        const seat = await this.seatRepo.findOne({
          where: { id: seatId },
          relations: ['section'],
        });
        if (!seat) throw new NotFoundException('Seat not found');
        if (seat.section.eventId !== eventId) throw new BadRequestException('El asiento no pertenece a este evento.');

        // Check for table purchase constraints
        if (seat.section.sectionType === 'table' && seat.section.tablePurchaseMode === 'whole') {
          const tableSeats = await this.seatRepo.find({
            where: { sectionId: seat.sectionId },
          });
          const overrides = seat.section.seatsConfig ? JSON.parse(seat.section.seatsConfig) : {};
          const availableTableSeats = tableSeats.filter(s => {
            const key = `seat-${s.seatNumber}`;
            const isReserved = overrides[key]?.reserved || false;
            const isDisabled = overrides[key]?.disabled || false;
            if (isDisabled || isReserved) return false;
            if (s.status === SeatStatus.SOLD) return false;
            return true;
          });
          const missingSeatIds = availableTableSeats.filter(s => !seatIds.includes(s.id));
          if (missingSeatIds.length > 0) {
            throw new BadRequestException(
              `Table "${seat.section.name}" is sold as a whole. Select all available seats.`
            );
          }
        }

        const price = this.getSeatPrice(seat);
        baseTotal += price;
        seatsInfo.push({
          seatId: seat.id,
          sectionId: seat.sectionId,
          sectionName: seat.section.name,
          rowLabel: seat.rowLabel,
          seatNumber: seat.seatNumber,
          price,
          section: seat.section,
        });
      }
    } else if (sectionId && quantity) {
      const section = await this.sectionRepo.findOne({ where: { id: sectionId } });
      if (!section) throw new NotFoundException('Section not found');
      if (section.eventId !== eventId) throw new BadRequestException('La sección no pertenece a este evento.');
      const price = Number(section.price);
      baseTotal = price * quantity;
      for (let i = 0; i < quantity; i++) {
        seatsInfo.push({
          seatId: '',
          sectionId: section.id,
          sectionName: section.name,
          rowLabel: 'GA',
          seatNumber: i + 1,
          price,
          section,
        });
      }
    }

    let maxTicketsPerUser: number | undefined;
    if (purchaseCode.referralCode) {
      const referral = await this.referralRepo.findOne({ where: { eventId, code: purchaseCode.referralCode } });
      maxTicketsPerUser = referral?.maxTicketsPerUser ?? 1;
      if (seatsInfo.length > maxTicketsPerUser) {
        throw new BadRequestException(`Este beneficio permite un máximo de ${maxTicketsPerUser} entrada(s) por usuario en este evento. Cada acompañante debe registrarse con su propia cuenta. Regresa a la selección y ajusta la cantidad de entradas.`);
      }
    }

    const discount = this.applyReferralDiscount(seatsInfo, purchaseCode.discountPercent);
    const feeSummary = this.calculateOrderFees(event, seatsInfo);
    baseTotal = feeSummary.baseTotal;
    const { lpFee, processingFee, total } = feeSummary;

    const cleanSeatsInfo = seatsInfo.map(({ section, ...rest }) => rest);

    return {
      baseTotal,
      lpFee,
      processingFee,
      total,
      ...discount,
      seatsInfo: cleanSeatsInfo,
      maxTicketsPerUser,
      paymentMethodTypes: this.getWebCheckoutPaymentMethodTypes((event.currency || 'USD').toLowerCase(), undefined, event.klarnaEnabled !== false),
    };
  }

  /**
   * Stripe Webhook Handler
   * Listens for 'checkout.session.completed' to:
   * 1. Mark Order as PAID
   * 2. Issue digital Tickets (with QR codes)
   * 3. Permanently mark Seats as SOLD
   * 4. Trigger confirmation email
   */
  async handleStripeWebhook(event: any) {
    if (['charge.dispute.created', 'charge.dispute.updated', 'charge.dispute.closed',
      'charge.dispute.funds_withdrawn', 'charge.dispute.funds_reinstated'].includes(event.type)) {
      await this.syncStripeDispute(event.data.object);
      return;
    }
    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      const session = event.data.object as any;

      // Setup mode: usuario guardó tarjeta sin comprar
      if (event.type === 'checkout.session.completed'
        && session.mode === 'setup'
        && session.setup_intent
        && session.metadata?.userId) {
        const userId = session.metadata.userId;
        try {
          const si = await this.stripe.setupIntents.retrieve(session.setup_intent, { expand: ['payment_method'] });
          const pm = si.payment_method;
          if (pm && typeof pm === 'object' && pm.card) {
            const existing = await this.paymentMethodRepo.findOne({ where: { providerId: pm.id } });
            if (!existing) {
              const count = await this.paymentMethodRepo.count({ where: { userId } });
              await this.paymentMethodRepo.save(this.paymentMethodRepo.create({
                userId,
                type: PaymentMethodType.CREDIT_CARD,
                brand: pm.card.brand || 'card',
                last4: pm.card.last4 || '****',
                providerId: pm.id,
                isDefault: count === 0,
              }));
            }
          }
        } catch (err) {
          console.error('Error saving card from setup session:', err);
        }
        return;
      }

      // Checkout can be complete while a delayed method is still unpaid.
      // Tickets are issued only after Stripe explicitly reports payment_status=paid.
      if (session.mode !== 'payment' || session.payment_status !== 'paid') return;
      await this.finalizePaidCheckoutSession(session);
      return;
    }

    if (event.type === 'checkout.session.async_payment_failed' || event.type === 'checkout.session.expired') {
      const session = event.data.object as any;
      const orderId = session.metadata?.orderId;
      if (orderId) await this.cancelPendingCheckoutOrder(orderId);
      return;
    }

    if (event.type === 'payment_intent.succeeded') {
      const paymentIntent = event.data.object as any;
      await this.finalizePaidPaymentIntent(paymentIntent);
      return;
    }

    if (event.type === 'charge.updated') {
      const charge = event.data.object as any;
      if (charge.payment_intent) {
        await this.reconcileStripeFee(undefined, charge.payment_intent as string, charge);
      }
    }
  }

  /** Only Stripe's current dispute state may change the organizer's balance. */
  private async syncStripeDispute(reference: any, eventId?: string): Promise<boolean> {
    if (!this.stripe) throw new BadRequestException('Stripe no está configurado.');
    const stripeId = (value: any): string | undefined => typeof value === 'string' ? value : value?.id;
    const chargeId = stripeId(reference.charge);
    let paymentIntentId = stripeId(reference.payment_intent);
    if (!paymentIntentId && chargeId) {
      const charge = await this.stripe.charges.retrieve(chargeId);
      paymentIntentId = stripeId(charge.payment_intent);
    }
    if (!paymentIntentId) throw new BadRequestException('La disputa no tiene un pago identificable.');
    const existing = await this.orderRepo.findOne({ where: { stripePaymentIntent: paymentIntentId } });
    if (!existing || (eventId && existing.eventId !== eventId)) return false;

    const organizerId = await this.orderRepo.manager.transaction(async (manager) => {
      // Use the same event lock as payout recording so a persisted reserve cannot
      // be missed by a concurrent payout. Lock order: event, then order.
      const event = await manager.getRepository(Event).findOne({
        where: { id: existing.eventId }, lock: { mode: 'pessimistic_write' },
      });
      if (!event) throw new NotFoundException('Evento de la disputa no encontrado.');
      const orders = manager.getRepository(Order);
      const order = await orders.findOne({
        where: { id: existing.id }, lock: { mode: 'pessimistic_write' },
      });
      if (!order || order.stripePaymentIntent !== paymentIntentId) {
        throw new BadRequestException('La disputa no coincide con la orden.');
      }
      // Fetch after acquiring the locks: duplicate/out-of-order notifications
      // cannot restore an obsolete state over a later Stripe resolution.
      const dispute = await this.stripe.disputes.retrieve(reference.id, { expand: ['charge'] });
      const charge = typeof dispute.charge === 'object'
        ? dispute.charge : await this.stripe.charges.retrieve(dispute.charge);
      const currency = (event.currency || 'USD').toLowerCase();
      if (stripeId(charge.payment_intent) !== order.stripePaymentIntent
        || charge.amount !== Math.round(Number(order.total) * 100)
        || dispute.currency !== currency || charge.currency !== currency
        || !Number.isSafeInteger(dispute.amount) || dispute.amount < 0
        || dispute.amount > charge.amount) {
        throw new BadRequestException('El importe o la moneda de la disputa no coincide con la compra.');
      }
      const disputes = { ...(order.stripeDisputes || {}), [dispute.id]: {
        id: dispute.id, status: dispute.status, amount: dispute.amount / 100, currency,
        evidenceDueBy: dispute.evidence_details?.due_by
          ? new Date(dispute.evidence_details.due_by * 1000).toISOString() : null,
      } };
      await orders.update(order.id, {
        stripeDisputes: disputes,
        organizerDisputeAdjustment: organizerDisputeAdjustment(order, disputes),
      });
      return event.organizerId;
    });
    // Failure is retried by Stripe; the persisted update itself is idempotent.
    await Promise.all([
      this.cache.del('admin:stats'), this.cache.del('admin:financials'),
      this.cache.del(`organizer:stats:${organizerId}`),
      this.cache.del(`organizer:events:${organizerId}`),
    ]);
    return true;
  }

  /** Explicit admin synchronization also covers disputes created before deployment. */
  async reconcileStripeDisputes(eventId: string) {
    if (!this.stripe) throw new BadRequestException('Stripe no está configurado.');
    if (!isUUID(eventId)) throw new BadRequestException('Evento inválido.');
    if (!await this.eventRepo.findOne({ where: { id: eventId }, select: ['id'] })) {
      throw new NotFoundException('Evento no encontrado.');
    }
    let updated = 0;
    let startingAfter: string | undefined;
    do {
      const page = await this.stripe.disputes.list({ limit: 100, ...(startingAfter ? { starting_after: startingAfter } : {}) });
      for (const dispute of page.data) {
        if (await this.syncStripeDispute(dispute, eventId)) updated++;
      }
      if (page.has_more && !page.data.length) throw new Error('Stripe returned an empty dispute page.');
      startingAfter = page.has_more ? page.data[page.data.length - 1].id : undefined;
    } while (startingAfter);
    return { updated };
  }

  /** Administrative payout checks only. Never called by checkout or ticket issuance. */
  async verifyOrganizerPayout(eventId: string): Promise<OrganizerPayoutVerification> {
    if (!isUUID(eventId)) throw new BadRequestException('Evento inválido.');
    if (!this.stripe) throw new ServiceUnavailableException('Por verificar: Stripe no está configurado.');
    const stripeId = (value: any) => typeof value === 'string' ? value : value?.id;
    const requestOptions = { timeout: 10_000, maxNetworkRetries: 0 };
    const knownDisputedCharges = new Set<string>();
    try {
      // Read the dispute index without writing orders or holding event locks.
      // This also catches inquiries even when the Charge's disputed flag is false.
      let startingAfter: string | undefined;
      const seen = new Set<string>();
      do {
        const page = await this.stripe.disputes.list({ limit: 100,
          ...(startingAfter ? { starting_after: startingAfter } : {}) }, requestOptions);
        for (const dispute of page.data) {
          if (seen.has(dispute.id) || !stripeId(dispute.charge)) throw new Error('Invalid dispute page');
          seen.add(dispute.id);
          knownDisputedCharges.add(stripeId(dispute.charge));
        }
        if (page.has_more && !page.data.length) throw new Error('Empty dispute page');
        startingAfter = page.has_more ? page.data[page.data.length - 1].id : undefined;
      } while (startingAfter);
    } catch {
      throw new ServiceUnavailableException('Por verificar: no se pudo consultar Stripe. No se registró el pago al organizador.');
    }
    const event = await this.eventRepo.findOne({ where: { id: eventId } });
    if (!event) throw new NotFoundException('Evento no encontrado.');
    const currency = (event.currency || 'USD').toLowerCase();
    const orders = await this.orderRepo.find({ where: { eventId, status: OrderStatus.PAID } });
    const report: OrganizerPayoutVerification = { eventId, currency, verifiedAt: Date.now(), orders: [] };
    const paymentIds = new Set<string>();
    let cursor = 0;
    let failed = false;
    const check = async (order: Order) => {
      const total = Math.round(Number(order.total) * 100);
      const subtotal = Math.round(Number(order.subtotal) * 100);
      const invalid = () => { throw new Error('Unverifiable Stripe payment'); };
      if (!Number.isSafeInteger(total) || !Number.isSafeInteger(subtotal)
        || total < 0 || subtotal < 0 || subtotal > total) invalid();
      let excludedTicketAmount = 0;
      if (total > 0) {
        let paymentId = order.stripePaymentIntent;
        if (!paymentId && order.stripeSessionId) {
          const session = await this.stripe.checkout.sessions.retrieve(order.stripeSessionId, {}, requestOptions);
          if (session.mode !== 'payment' || session.amount_total !== total || session.currency !== currency
            || (session.metadata?.orderId && session.metadata.orderId !== order.id)) invalid();
          paymentId = stripeId(session.payment_intent);
        }
        if (!paymentId || paymentIds.has(paymentId)) invalid();
        paymentIds.add(paymentId);
        const intent = await this.stripe.paymentIntents.retrieve(paymentId, { expand: ['latest_charge'] }, requestOptions);
        if (intent.id !== paymentId || intent.amount !== total || intent.currency !== currency
          || (intent.metadata?.orderId && intent.metadata.orderId !== order.id)
          || (intent.metadata?.eventId && intent.metadata.eventId !== eventId)) invalid();
        if (['canceled', 'requires_payment_method'].includes(intent.status) && intent.amount_received === 0) {
          excludedTicketAmount = subtotal / 100;
        } else {
          // Processing/authorized payments are not available money. Fail closed
          // instead of pretending that an uncertain payment is a settled sale.
          if (intent.status !== 'succeeded' || intent.amount_received !== total) invalid();
          const charge = typeof intent.latest_charge === 'object' ? intent.latest_charge
            : intent.latest_charge ? await this.stripe.charges.retrieve(intent.latest_charge, {}, requestOptions) : null;
          if (!charge || stripeId(charge.payment_intent) !== paymentId || charge.amount !== total
            || charge.currency !== currency || charge.paid !== true || charge.captured !== true
            || charge.amount_captured !== total || charge.status !== 'succeeded'
            || !Number.isSafeInteger(charge.amount_refunded) || charge.amount_refunded < 0
            || charge.amount_refunded > total) invalid();
          let disputed = 0;
          if (charge.disputed || knownDisputedCharges.has(charge.id)) {
            let startingAfter: string | undefined;
            const seen = new Set<string>();
            do {
              const page = await this.stripe.disputes.list({ charge: charge.id, limit: 100,
                ...(startingAfter ? { starting_after: startingAfter } : {}) }, requestOptions);
              if (!page.data.length && (charge.disputed || page.has_more || startingAfter)) invalid();
              for (const dispute of page.data) {
                if (seen.has(dispute.id) || stripeId(dispute.charge) !== charge.id
                  || dispute.currency !== currency || !Number.isSafeInteger(dispute.amount)
                  || dispute.amount < 0 || dispute.amount > total) invalid();
                seen.add(dispute.id);
                if (disputeWithholdsPayout(dispute.status)) disputed += dispute.amount;
              }
              startingAfter = page.has_more ? page.data[page.data.length - 1].id : undefined;
            } while (startingAfter);
          }
          // Refund and dispute deductions share one cap and are never charged
          // twice on top of the reserve already displayed in the dashboard.
          excludedTicketAmount = Math.max(Number(order.organizerDisputeAdjustment || 0),
            Math.round(subtotal * Math.min(total, charge.amount_refunded + disputed) / total) / 100);
        }
      }
      report.orders.push({ id: order.id, fingerprint: payoutOrderFingerprint(order), excludedTicketAmount });
    };
    const results = await Promise.allSettled(Array.from({ length: Math.min(4, orders.length) }, async () => {
      while (!failed && cursor < orders.length) {
        const order = orders[cursor++];
        try { await check(order); } catch (error) { failed = true; throw error; }
      }
    }));
    if (results.some(result => result.status === 'rejected')) {
      throw new ServiceUnavailableException('Por verificar: no se pudieron confirmar todos los cobros con Stripe. No se registró el pago al organizador.');
    }
    return report;
  }

  private async finalizePaidCheckoutSession(session: any) {
    const orderId = session.metadata?.orderId;
    if (!orderId) return;

    const order = await this.orderRepo.findOne({ where: { id: orderId } });
    if (!order) return;
    const paymentIntentId = typeof session.payment_intent === 'string'
      ? session.payment_intent
      : session.payment_intent?.id;
    await this.finalizePaidOrder(
      orderId,
      paymentIntentId,
      session.customer_details?.email || session.metadata?.buyerEmail,
      session.customer_details?.name || session.metadata?.buyerName,
    );
    if (paymentIntentId && order.salesChannel === 'online') {
      await this.reconcileStripeFee(orderId, paymentIntentId);
    }
  }

  private async finalizePaidPaymentIntent(paymentIntent: any) {
    const orderId = paymentIntent?.metadata?.orderId;
    if (!orderId) return;

    const order = await this.orderRepo.findOne({ where: { id: orderId } });
    if (!order) return;
    if (order.stripePaymentIntent && order.stripePaymentIntent !== paymentIntent.id) return;
    if (paymentIntent.status !== 'succeeded') return;

    await this.finalizePaidOrder(
      orderId,
      paymentIntent.id,
      paymentIntent.metadata?.buyerEmail || undefined,
      paymentIntent.metadata?.buyerName || undefined,
    );
    if ((order.salesChannel || 'online') === 'online') {
      await this.reconcileStripeFee(orderId, paymentIntent.id);
    }
  }

  private async reconcileStripeFee(orderId?: string, paymentIntentId?: string, suppliedCharge?: any) {
    if (!this.stripe || !paymentIntentId) return;

    const order = orderId
      ? await this.orderRepo.findOne({ where: { id: orderId } })
      : await this.orderRepo.findOne({ where: { stripePaymentIntent: paymentIntentId } });
    if (!order || (order.salesChannel || 'online') !== 'online') return;

    try {
      const paymentIntent = await this.stripe.paymentIntents.retrieve(paymentIntentId, {
        expand: ['payment_method', 'latest_charge.balance_transaction'],
      });
      const expandedCharge = paymentIntent.latest_charge && typeof paymentIntent.latest_charge === 'object'
        ? paymentIntent.latest_charge
        : null;
      const charge = suppliedCharge || expandedCharge || (paymentIntent.latest_charge
        ? await this.stripe.charges.retrieve(paymentIntent.latest_charge, { expand: ['balance_transaction'] })
        : null);
      const paymentMethodType = charge?.payment_method_details?.type
        || (paymentIntent.payment_method && typeof paymentIntent.payment_method === 'object'
          ? paymentIntent.payment_method.type
          : null);

      if (paymentMethodType !== 'klarna') {
        await this.orderRepo.update(order.id, {
          paymentMethodType: paymentMethodType || null,
          organizerProcessingAdjustment: 0,
          stripeFeeReconciliationStatus: STRIPE_FEE_RECONCILIATION_NOT_REQUIRED,
          stripeFeeReconciledAt: new Date(),
          stripeChargeId: charge?.id || null,
        });
        return;
      }

      const balanceTransaction = charge?.balance_transaction && typeof charge.balance_transaction === 'object'
        ? charge.balance_transaction
        : charge?.balance_transaction
          ? await this.stripe.balanceTransactions.retrieve(charge.balance_transaction)
          : null;

      if (!balanceTransaction) {
        await this.orderRepo.update(order.id, {
          paymentMethodType: 'klarna',
          stripeFeeReconciliationStatus: STRIPE_FEE_RECONCILIATION_PENDING,
          stripeChargeId: charge?.id || null,
        });
        return;
      }

      const actualStripeFee = this.roundMoney(Number(balanceTransaction.fee || 0) / 100);
      const standardCardFee = this.roundMoney(Number(order.total || 0) * STRIPE_PERCENTAGE + STRIPE_FIXED);
      const organizerProcessingAdjustment = this.roundMoney(Math.max(0, actualStripeFee - standardCardFee));
      await this.orderRepo.update(order.id, {
        paymentMethodType: 'klarna',
        actualStripeFee,
        standardCardFee,
        organizerProcessingAdjustment,
        stripeFeeReconciliationStatus: STRIPE_FEE_RECONCILIATION_RECONCILED,
        stripeFeeReconciledAt: new Date(),
        stripeChargeId: charge?.id || null,
        stripeBalanceTransactionId: balanceTransaction.id || null,
      });
    } catch (error: any) {
      console.error(`[StripeFee] Could not reconcile order ${order.id}:`, error?.message || error);
      await this.orderRepo.update(order.id, {
        stripeFeeReconciliationStatus: STRIPE_FEE_RECONCILIATION_PENDING,
      });
    }
  }

  private async cancelPendingCheckoutOrder(orderId: string) {
    const order = await this.orderRepo.findOne({ where: { id: orderId } });
    if (!order || order.status !== OrderStatus.PENDING) return;

    await this.orderRepo.update(order.id, { status: OrderStatus.CANCELLED });
    const seats = JSON.parse(order.seatsData || '[]') as Array<{ seatId?: string }>;
    const seatIds = seats.map((seat) => seat.seatId).filter(Boolean) as string[];
    if (seatIds.length > 0) {
      await this.seatRepo
        .createQueryBuilder()
        .update(Seat)
        .set({ status: SeatStatus.AVAILABLE, lockedBy: null as any, lockExpiresAt: null as any })
        .whereInIds(seatIds)
        .andWhere('status = :status', { status: SeatStatus.LOCKED })
        .andWhere('"lockedBy" = :userId', { userId: order.userId })
        .execute();
    }
    await this.invalidateUserPurchasesCache(order.userId);
  }

  /**
   * Cron: auto-recover PENDING orders whose Stripe payment succeeded but
   * whose webhook was never processed (cold start, wrong secret, etc.).
   * Runs every 5 minutes. Only processes orders older than 10 minutes
   * (gives Stripe time to deliver the webhook first).
   */
  @Cron('*/10 * * * * *')
  async recoverMissedWebhooks() {
    if (!this.stripe) return;

    const fiveSecondsAgo = new Date(Date.now() - 5 * 1000);
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const pendingOrders = await this.orderRepo.find({
      where: { status: OrderStatus.PENDING },
    });

    // Also catch PAID orders where ticket creation failed mid-flight (partial failure)
    const paidOrders = await this.orderRepo
      .createQueryBuilder('order')
      .where('order.status = :status', { status: OrderStatus.PAID })
      .andWhere('order.createdAt > :cutoff', { cutoff: twentyFourHoursAgo })
      .andWhere(
        'NOT EXISTS (SELECT 1 FROM tickets t WHERE t."orderId" = order.id)',
      )
      .getMany();

    const staleOrders = [
      ...pendingOrders.filter(o => {
        const created = new Date(o.createdAt);
        return created < fiveSecondsAgo && created > twentyFourHoursAgo;
      }),
      ...paidOrders,
    ];

    if (staleOrders.length === 0) return;
    console.log(`[Cron] Checking ${staleOrders.length} stale orders against Stripe...`);

    for (const order of staleOrders) {
      try {
        let session: any = null;

        if (order.stripePaymentIntent && !order.stripeSessionId) {
          const paymentIntent = await this.stripe.paymentIntents.retrieve(order.stripePaymentIntent);
          if (paymentIntent.status === 'requires_capture') {
            const captured = await this.stripe.paymentIntents.capture(order.stripePaymentIntent);
            await this.finalizePaidPaymentIntent(captured);
          } else if (paymentIntent.status === 'succeeded') {
            await this.finalizePaidPaymentIntent(paymentIntent);
          }
          continue;
        }

        if (order.stripeSessionId) {
          // Fast path: retrieve the exact session by stored ID
          session = await this.stripe.checkout.sessions.retrieve(order.stripeSessionId);
        } else {
          // Fallback: search recent sessions by orderId in metadata
          const list = await this.stripe.checkout.sessions.list({ limit: 100 });
          session = list.data.find((s: any) => s.metadata?.orderId === order.id) ?? null;
        }

        if (!session || session.payment_status !== 'paid') continue;

        console.log(`[Cron] Recovering order ${order.id} — Stripe session ${session.id} is paid`);
        await this.handleStripeWebhook({
          type: 'checkout.session.completed',
          data: { object: session },
        });
      } catch (err: any) {
        console.error(`[Cron] Error recovering order ${order.id}:`, err.message);
      }
    }
  }

  /**
   * Balance transactions can appear shortly after payment confirmation.
   * Retry only unresolved new web payments; ticket fulfillment is independent.
   */
  @Cron('15 * * * * *')
  async reconcilePendingStripeFees() {
    if (!this.stripe) return;
    const unresolved = await this.orderRepo
      .createQueryBuilder('pendingOrder')
      .where('pendingOrder.status = :status', { status: OrderStatus.PAID })
      .andWhere('pendingOrder.stripeFeeReconciliationStatus = :reconciliationStatus', {
        reconciliationStatus: STRIPE_FEE_RECONCILIATION_PENDING,
      })
      .andWhere('pendingOrder.stripePaymentIntent IS NOT NULL')
      .orderBy('pendingOrder.paidAt', 'ASC')
      .limit(50)
      .getMany();

    for (const order of unresolved) {
      await this.reconcileStripeFee(order.id, order.stripePaymentIntent);
    }
  }

  /**
   * Admin recovery: manually fulfill a PENDING order whose Stripe payment
   * succeeded but whose webhook was never processed (network failure, wrong
   * secret, cold-start race, etc.).
   * Verifies payment via Stripe API before issuing tickets.
   */
  /**
   * Re-sends the digital ticket email for the order that owns the given ticket
   * code. Only the buyer (order owner) may trigger it. Lets users regenerate the
   * email on demand (e.g. to receive the latest version) without buying again.
   */
  async resendTicketEmailByCode(
    code: string,
    requesterId: string,
    options?: { overrideEmail?: string; isAdmin?: boolean },
  ) {
    const ticket = await this.ticketRepo.findOne({ where: { ticketCode: code } });
    if (!ticket) throw new NotFoundException('Entrada no encontrada');
    if (ticket.status === TicketStatus.REVOKED) {
      throw new BadRequestException('Una entrada revocada no se puede reenviar.');
    }

    const order = await this.orderRepo.findOne({
      where: { id: ticket.orderId },
      relations: ['user', 'event', 'event.organizer'],
    });
    if (!order || !order.user) throw new NotFoundException('Pedido no encontrado');
    const isOwner = order.userId === requesterId;
    const isOrganizer = !!requesterId && order.event?.organizerId === requesterId;
    if (!isOwner && !isOrganizer && !options?.isAdmin) {
      throw new ForbiddenException('No autorizado');
    }

    // Optionally send to a corrected address (e.g. buyer typed icloud.con).
    let targetEmail = order.user.email;
    if (options?.overrideEmail) {
      const fixed = options.overrideEmail.trim();
      if (!isValidEmailFormat(fixed)) {
        throw new BadRequestException('El correo de destino no es válido.');
      }
      const suggestion = suggestEmailFix(fixed);
      if (suggestion) {
        throw new BadRequestException(`Revisa el correo: ¿quisiste decir ${suggestion}?`);
      }
      targetEmail = fixed;
    }

    const tickets = (await this.ticketRepo.find({ where: { orderId: order.id } }))
      .filter((orderTicket) => orderTicket.status !== TicketStatus.REVOKED);
    if (!tickets.length) throw new NotFoundException('No hay entradas en este pedido');
    const courtesyMetadata = this.getCourtesyMetadata(order);

    const delivery = await this.claimTicketEmailDelivery(order.id, targetEmail, 'manual');
    if (!delivery.claimed) {
      return { success: true, email: targetEmail, alreadySent: true };
    }

    try {
      await this.mailService.sendTicketEmail(
        targetEmail,
        order.user.firstName,
        order.event.title,
        tickets,
        {
          venueName: order.event.venueName,
          venueAddress: order.event.venueAddress,
          eventDate: order.event.eventDate?.toString(),
          eventTimezone: order.event.eventTimezone,
          currency: order.event.currency || 'USD',
          subtotal: Number(order.subtotal || 0),
          lpFee: Number(order.lpFee || 0),
          processingFee: Number(order.processingFee || 0),
          total: Number(order.total || 0),
          organizerEmail: order.event.organizer?.email || null,
          courtesyType: courtesyMetadata?.courtesyType,
          attendeeName: courtesyMetadata?.recipientName || undefined,
          courtesyNote: courtesyMetadata?.note,
        },
        { includeOperationalCopies: false },
      );
      await this.completeTicketEmailDelivery(order.id, delivery.attemptId, 'sent');
    } catch (error: any) {
      await this.completeTicketEmailDelivery(
        order.id,
        delivery.attemptId,
        'failed',
        error?.message || 'Email delivery failed',
      );
      throw error;
    }

    return { success: true, email: targetEmail, alreadySent: false };
  }

  async fulfillPendingOrder(orderId: string) {
    const order = await this.orderRepo.findOne({
      where: { id: orderId },
      relations: ['user', 'event'],
    });
    if (!order) throw new NotFoundException(`Order ${orderId} not found`);
    if (order.status === OrderStatus.PAID) {
      const ticketCount = await this.ticketRepo.count({ where: { orderId } });
      if (ticketCount > 0) return { alreadyProcessed: true, status: order.status, ticketCount };
      // PAID but no tickets — fall through to re-issue
    } else if (order.status !== OrderStatus.PENDING) {
      return { alreadyProcessed: true, status: order.status, ticketCount: 0 };
    }

    // Verify payment with Stripe before issuing tickets
    if (!this.stripe) throw new BadRequestException('Stripe not configured');
    if (!order.stripeSessionId) throw new NotFoundException('No Stripe session ID stored for this order');

    const session = await this.stripe.checkout.sessions.retrieve(order.stripeSessionId);
    if (!session) throw new NotFoundException('Stripe session not found');
    if (session.payment_status !== 'paid') {
      throw new BadRequestException(`Payment not completed — Stripe status: ${session.payment_status}`);
    }

    // Reuse the webhook fulfillment path
    await this.handleStripeWebhook({
      type: 'checkout.session.completed',
      data: { object: session },
    });

    const tickets = await this.ticketRepo.find({ where: { orderId } });
    return { recovered: true, ticketCount: tickets.length, sessionId: session.id };
  }

  /**
   * Retrieves all orders for a specific user.
   */
  async getUserOrders(userId: string, page: number = 1, limit: number = 20) {
    const cacheKey = page === 1 && limit === 20
      ? this.getUserPurchasesCacheKey('orders', userId)
      : null;
    if (cacheKey) {
      const cached = await this.cache.get<any>(cacheKey);
      if (cached) return cached;
    }

    const skip = (page - 1) * limit;
    const ordersQuery = this.orderRepo
      .createQueryBuilder('o')
      .leftJoin('o.event', 'e')
      .select([
        'o.id', 'o.userId', 'o.eventId', 'o.subtotal', 'o.lpFee', 'o.processingFee',
        'o.total', 'o.status', 'o.ticketCount', 'o.paidAt', 'o.createdAt',
        'e.id', 'e.title', 'e.slug', 'e.eventDate', 'e.venueName', 'e.status', 'e.currency',
      ])
      .where('o.userId = :userId', { userId })
      .orderBy('o.paidAt', 'DESC', 'NULLS LAST')
      .addOrderBy('o.createdAt', 'DESC')
      .skip(skip)
      .take(limit);
    const [orders, total] = await Promise.all([
      ordersQuery.getMany(),
      this.orderRepo.count({ where: { userId } }),
    ]);
    const result = {
      data: orders,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    };
    if (cacheKey) await this.cache.set(cacheKey, result, USER_PURCHASES_CACHE_TTL);
    return result;
  }

  /**
   * Retrieves all tickets for a specific user, optionally filtered by Stripe Session ID.
   */
  async getUserTickets(userId: string, sessionId?: string, page: number = 1, limit: number = 12, orderId?: string) {
    const cacheKey = !sessionId && !orderId && page === 1 && limit === 12
      ? this.getUserPurchasesCacheKey('tickets', userId)
      : null;
    if (cacheKey) {
      const cached = await this.cache.get<any>(cacheKey);
      if (cached) return cached;
    }

    const skip = (page - 1) * limit;
    const qb = this.ticketRepo
      .createQueryBuilder('t')
      .leftJoin('t.event', 'e')
      .addSelect(['t', 'e.id', 'e.title', 'e.slug', 'e.eventDate', 'e.venueName', 'e.venueAddress', 'e.status', 'e.eventTimezone', 'e.currency'])
      .where('t.userId = :userId', { userId })
      .orderBy('t.createdAt', 'DESC')
      .skip(skip)
      .take(limit);

    if (sessionId) {
      const order = await this.orderRepo.findOne({ where: { stripeSessionId: sessionId }, select: ['id'] });
      if (order) qb.andWhere('t.orderId = :orderId', { orderId: order.id });
    }

    if (orderId) qb.andWhere('t.orderId = :registrationOrderId', { registrationOrderId: orderId });

    const [tickets, total] = await qb.getManyAndCount();
    const result = {
      data: tickets,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    };
    if (cacheKey) await this.cache.set(cacheKey, result, USER_PURCHASES_CACHE_TTL);
    return result;
  }

  /**
   * Finds a ticket by its unique public code (used for scanning).
   */
  /**
   * Internal lookup — returns the full ticket entity with relations.
   * Used by wallet pass generation and email resend, NOT exposed directly.
   */
  async getTicketByCode(code: string) {
    const ticket = await this.ticketRepo.findOne({
      where: { ticketCode: code },
      relations: ['event', 'user', 'order'],
    });
    if (!ticket) throw new NotFoundException('Ticket not found');
    return ticket;
  }

  /**
   * Returns the ticket's QR as a PNG buffer (public). Mail clients that block
   * inline CID images can still load this URL, so the confirmation email always
   * shows a working QR.
   */
  async getTicketQrPng(code: string): Promise<Buffer> {
    const ticket = await this.ticketRepo.findOne({
      where: { ticketCode: code },
      select: ['id', 'ticketCode', 'qrData'],
    });
    if (!ticket) throw new NotFoundException('Ticket not found');

    // Prefer the stored data-URL; fall back to regenerating from the verify URL.
    const stored = ticket.qrData || '';
    if (stored.startsWith('data:image/png;base64,')) {
      return Buffer.from(stored.replace(/^data:image\/png;base64,/, ''), 'base64');
    }
    const appUrl = this.configService.get('APP_URL');
    return QRCode.toBuffer(`${appUrl}/verify/${ticket.ticketCode}`, { width: 320, margin: 1 });
  }

  private getCourtesyMetadata(order: any): {
    recipientName: string | null;
    courtesyType: 'courtesy' | 'sponsor' | 'press' | 'staff';
    note: string;
  } | null {
    if (order?.salesChannel !== 'complimentary') return null;
    try {
      const firstSeat = JSON.parse(order.seatsData || '[]')?.[0];
      const validTypes = ['courtesy', 'sponsor', 'press', 'staff'];
      return {
        recipientName: typeof firstSeat?.recipientName === 'string'
          ? firstSeat.recipientName.trim() || null
          : null,
        courtesyType: validTypes.includes(firstSeat?.courtesyType)
          ? firstSeat.courtesyType
          : 'courtesy',
        note: typeof firstSeat?.note === 'string' ? firstSeat.note.trim() : '',
      };
    } catch {
      return { recipientName: null, courtesyType: 'courtesy', note: '' };
    }
  }

  private sanitizeTicket(ticket: Ticket) {
    const u = ticket.user;
    const order = (ticket as any).order;
    const courtesyMetadata = this.getCourtesyMetadata(order);
    const courtesyRecipientName = courtesyMetadata?.recipientName || null;
    const attendeeName = courtesyRecipientName ||
      [u?.firstName, u?.lastName].filter(Boolean).join(' ').trim() || 'Invitado';
    return {
      // Fields the digital ticket / receipt needs. The QR and the attendee's
      // name are part of the ticket itself, so they are shown here. We still
      // withhold the buyer's email, phone, address, password hash and any other
      // account data — only the order's money breakdown is exposed for the receipt.
      id: ticket.id,
      ticketCode: ticket.ticketCode,
      orderId: ticket.orderId,
      status: ticket.status,
      sectionName: ticket.sectionName,
      rowLabel: ticket.rowLabel,
      seatNumber: ticket.seatNumber,
      seatLabel: (ticket as any).seatLabel ?? null,
      price: ticket.price,
      qrData: ticket.qrData,
      createdAt: ticket.createdAt,
      attendeeName,
      isCourtesy: order?.salesChannel === 'complimentary',
      courtesyRecipientName,
      courtesyType: courtesyMetadata?.courtesyType || null,
      // Minimal buyer shape so existing receipt UI (ticket.user.firstName/lastName)
      // keeps working — name only, no contact details.
      user: u ? { firstName: u.firstName, lastName: u.lastName } : null,
      order: order
        ? {
            id: order.id,
            subtotal: order.subtotal,
            lpFee: order.lpFee,
            processingFee: order.processingFee,
            total: order.total,
          }
        : null,
      event: ticket.event
        ? {
            id: ticket.event.id,
            title: ticket.event.title,
            slug: ticket.event.slug,
            eventDate: ticket.event.eventDate,
            eventTimezone: ticket.event.eventTimezone,
            venueName: ticket.event.venueName,
            venueAddress: ticket.event.venueAddress,
            imageUrl: ticket.event.imageUrl,
            bannerImageUrl: ticket.event.bannerImageUrl,
            currency: ticket.event.currency,
          }
        : null,
    };
  }

  async getTicketForViewer(code: string, user: any) {
    const ticket = await this.getTicketByCode(code);
    const isOwner = ticket.userId === user?.id;
    const isOrganizer = ticket.event?.organizerId === user?.id;
    const isAdmin = user?.role === UserRole.ADMIN;
    let hasScannerAccess = false;
    if (!isOwner && !isOrganizer && !isAdmin && user?.id) {
      hasScannerAccess = !!(await this.scannerAccessRepo.findOne({
        where: {
          eventId: ticket.eventId,
          userId: user.id,
          status: ScannerAccessStatus.APPROVED,
        },
      }));
    }
    if (!isOwner && !isOrganizer && !isAdmin && !hasScannerAccess) {
      throw new ForbiddenException('No tienes permiso para ver esta entrada.');
    }
    return this.sanitizeTicket(ticket);
  }

  async getGuestTicketByCode(code: string, access: string) {
    const ticket = await this.getTicketByCode(code);
    if (!this.validateGuestTicketAccess(ticket, access)) {
      throw new ForbiddenException('El enlace de la entrada no es válido o ya venció.');
    }
    return this.sanitizeTicket(ticket);
  }

  async getSharedTicketByCode(code: string) {
    // Installed clients already share the random code printed in the entry QR.
    if (!/^[A-Z0-9_-]{12}$/.test(code)) throw new NotFoundException('Entrada no disponible');

    const ticket = await this.ticketRepo.findOne({
      where: { ticketCode: code },
      relations: ['event', 'order'],
    });
    const order = ticket?.order;
    const event = ticket?.event;
    if (!ticket || !event || event.status === EventStatus.CANCELLED
      || order?.status !== OrderStatus.PAID
      || order.salesChannel === DOOR_SALE_TAP_TO_PAY_CHANNEL
      || order.salesChannel === 'complimentary'
      || (ticket.status !== TicketStatus.ACTIVE && ticket.status !== TicketStatus.USED)) {
      throw new NotFoundException('Entrada no disponible');
    }

    const orderSubtotal = Number(order.subtotal);
    const feeShare = orderSubtotal > 0 ? Number(ticket.price) / orderSubtotal : 1;
    return {
      ticketCode: ticket.ticketCode,
      status: ticket.status,
      sectionName: ticket.sectionName,
      rowLabel: ticket.rowLabel,
      seatNumber: ticket.seatNumber,
      price: ticket.price,
      qrData: ticket.qrData,
      createdAt: ticket.createdAt,
      receiptAmounts: {
        lpFee: Number(order.lpFee || 0) * feeShare,
        processingFee: Number(order.processingFee || 0) * feeShare,
      },
      event: {
        title: event.title,
        eventDate: event.eventDate,
        eventTimezone: event.eventTimezone,
        venueName: event.venueName,
        venueAddress: event.venueAddress,
        currency: event.currency,
      },
    };
  }

  /**
   * Authorization helper: ensure the requesting user owns the event (or is admin).
   * Prevents IDOR where any authenticated user could read another organizer's
   * sales, attendee emails or scanner stats by guessing an event id.
   */
  private async assertEventAccess(eventId: string, user: { id: string; role?: string }) {
    const event = await this.eventRepo.findOne({ where: { id: eventId } });
    if (!event) throw new NotFoundException('Evento no encontrado');
    if (user?.role !== UserRole.ADMIN && event.organizerId !== user?.id) {
      throw new ForbiddenException('No tienes permiso para acceder a este evento');
    }
    return event;
  }

  /**
   * Validates a ticket (Scanning Logic).
   * Ensures the user has permission to scan and that the ticket hasn't been used.
   */
  async getScannerEventStats(eventId: string, user: { id: string; role?: string }) {
    await this.assertEventAccess(eventId, user);
    return this.computeScannerEventStats(eventId);
  }

  /** Internal scanner-access bridge; caller must authorize the employee first. */
  async getScannerEventStatsForApprovedEmployee(eventId: string) {
    return this.computeScannerEventStats(eventId);
  }

  // Internal stats computation without an ownership check — only called from
  // contexts that have already authorized the caller (e.g. validateTicket).
  private async computeScannerEventStats(eventId: string) {
    // Capacity per section is computed in ONE aggregated query instead of a
    // per-section count loop (which made gate scanning slow). For seated
    // sections we need the real seat count, so we LEFT JOIN + GROUP BY and let
    // SQL count seats in a single round-trip.
    const sectionRows: Array<{
      sectionType: string; capacity: string | number; rows: string | number;
      seatsPerRow: string | number; seatCount: string | number;
    }> = await this.sectionRepo
      .createQueryBuilder('section')
      .select('section.sectionType', 'sectionType')
      .addSelect('section.capacity', 'capacity')
      .addSelect('section.rows', 'rows')
      .addSelect('section.seatsPerRow', 'seatsPerRow')
      .addSelect('COUNT(seat.id)', 'seatCount')
      .leftJoin(Seat, 'seat', 'seat.sectionId = section.id')
      .where('section.eventId = :eventId', { eventId })
      .groupBy('section.id')
      .getRawMany();

    let totalCapacity = 0;
    for (const row of sectionRows) {
      const type = String(row.sectionType || '').toLowerCase();
      if (type === 'stage' || type === 'decor') continue;
      const capField = Number(row.capacity) || 0;
      const rowsCalc = (Number(row.rows) || 0) * (Number(row.seatsPerRow) || 0);
      const seatCount = Number(row.seatCount) || 0;
      totalCapacity += type === 'standing'
        ? Math.max(capField, rowsCalc)     // GA: no seat records
        : Math.max(seatCount, rowsCalc);   // seated/vip/table
    }

    // One snapshot across all devices/channels. Free invitations consume
    // capacity, but must not inflate paid sales (same rule as inventory).
    const counts = await this.ticketRepo.createQueryBuilder('ticket')
      .leftJoin(Order, 'ticketOrder', 'ticketOrder.id = ticket.orderId')
      .select("COUNT(CASE WHEN ticket.status = 'active' THEN 1 END)", 'active')
      .addSelect("COUNT(CASE WHEN ticket.status = 'used' THEN 1 END)", 'used')
      .addSelect(`COUNT(CASE WHEN ticketOrder.salesChannel = 'complimentary'
        OR (COALESCE(ticket.price, 0) = 0 AND COALESCE(ticketOrder.total, 0) = 0)
        THEN 1 END)`, 'courtesy')
      .where('ticket.eventId = :eventId', { eventId })
      .andWhere('ticket.status IN (:...statuses)', { statuses: [TicketStatus.ACTIVE, TicketStatus.USED] })
      .getRawOne();
    const activeTickets = Number(counts?.active) || 0;
    const usedTickets = Number(counts?.used) || 0;
    const courtesyTickets = Number(counts?.courtesy) || 0;
    const totalIssued = activeTickets + usedTickets;

    return {
      totalCapacity,
      totalIssued,
      totalPurchased: totalIssued, // Legacy issued-count alias for older clients.
      soldTickets: totalIssued - courtesyTickets,
      courtesyTickets,
      ticketsToScan: activeTickets,
      ticketsEntered: usedTickets,
    };
  }

  async validateTicket(code: string, user: any, options?: { eventId?: string; allowScannerAccess?: boolean; admissionMethod?: 'qr' | 'manual' }) {
    if (options?.eventId && !options.allowScannerAccess) {
      await this.assertEventAccess(options.eventId, user);
    }
    // Lightweight lookup — only the fields needed to authorize + display the
    // scan result. The heavy event/order relations and per-event stats are NOT
    // loaded here, so the gate response is near-instant. The scanner UI keeps
    // its live counts fresh via the separate /scanner-stats polling endpoint.
    const ticket = await this.ticketRepo.findOne({
      where: { ticketCode: code },
      relations: ['user', 'event'],
    });
    if (!ticket) {
      return { valid: false, reason: 'not_found', message: 'No encontramos un ticket con este código.' };
    }

    if (options?.eventId && ticket.eventId !== options.eventId) {
      return {
        valid: false,
        reason: 'wrong_event',
        message: 'Este ticket está activo, pero pertenece a otro evento. Selecciona el evento correcto.',
      };
    }

    // Authorization: admins, event organizer, or a pre-approved scanner access flow.
    if (!options?.allowScannerAccess && user.role !== 'admin' && ticket.event?.organizerId !== user.id) {
      throw new ForbiddenException('You do not have permission to validate tickets for this event');
    }

    if (ticket.status === TicketStatus.USED) {
      return { valid: false, reason: 'used', message: 'Este ticket ya fue escaneado anteriormente.', ticket };
    }
    if (ticket.status === TicketStatus.REVOKED) {
      return { valid: false, reason: 'revoked', message: 'Esta entrada fue revocada y no permite acceso.', ticket };
    }
    if (ticket.status === TicketStatus.CANCELLED) {
      return { valid: false, reason: 'cancelled', message: 'Este ticket fue cancelado y no permite entrada.', ticket };
    }

    // Atomic state transition prevents two devices from accepting the same QR
    // at the same time during a busy entrance.
    const admission = { status: TicketStatus.USED, usedAt: new Date(), usedBy: user.id, admissionMethod: options?.admissionMethod || 'qr' as const };
    const update = await this.ticketRepo.update(
      { id: ticket.id, status: TicketStatus.ACTIVE },
      admission,
    );
    if (!update.affected) {
      return { valid: false, reason: 'used', message: 'Este ticket acaba de ser escaneado en otro dispositivo.', ticket };
    }
    Object.assign(ticket, admission);
    if (ticket.event?.organizerId) {
      try { await this.cache.del(`organizer:stats:${ticket.event.organizerId}`); } catch { /* Admission is already persisted. */ }
    }
    return { valid: true, reason: 'accepted', message: 'Entrada confirmada.', ticket };
  }

  /**
   * Aggregate sales data for an event.
   */
  async getEventSales(eventId: string, user: { id: string; role?: string }) {
    await this.assertEventAccess(eventId, user);
    const orders = await this.orderRepo.find({
      where: { eventId, status: OrderStatus.PAID },
      relations: ['user'],
      order: { paidAt: 'DESC', createdAt: 'DESC' },
    });
    const ordersMissingPaidAt = orders.filter((order) => !order.paidAt);
    if (ordersMissingPaidAt.length > 0) {
      await Promise.all(
        ordersMissingPaidAt.map((order) =>
          this.orderRepo.update(order.id, { paidAt: order.createdAt }),
        ),
      );
      ordersMissingPaidAt.forEach((order) => {
        order.paidAt = order.createdAt;
      });
    }
    const tickets = await this.ticketRepo.find({
      where: {
        eventId,
        status: In([TicketStatus.ACTIVE, TicketStatus.USED]),
      },
      order: { createdAt: 'ASC' },
    });
    const orderIds = new Set(orders.map((order) => order.id));
    if (orderIds.size > 0) {
      const ticketsByOrder = new Map<string, Ticket[]>();
      tickets.filter((ticket) => orderIds.has(ticket.orderId)).forEach((ticket) => {
        const existingTickets = ticketsByOrder.get(ticket.orderId) || [];
        existingTickets.push(ticket);
        ticketsByOrder.set(ticket.orderId, existingTickets);
      });
      orders.forEach((order) => {
        (order as any).tickets = ticketsByOrder.get(order.id) || [];
      });
    }

    // Organizer revenue = ticket sales only (subtotal), excluding the buyer's service fee.
    const totalRevenue = orders.reduce((sum, o) => sum + Number(o.subtotal), 0);
    const totalTickets = orders.reduce((sum, o) => sum + o.ticketCount, 0);
    const sections = await this.sectionRepo.find({ where: { eventId } });
    const sectionIds = sections.map((section) => section.id);
    const seats = sectionIds.length > 0
      ? await this.seatRepo.find({ where: { sectionId: In(sectionIds) } })
      : [];
    const inventory = this.buildEventInventorySummary(sections, seats, tickets, orders);
    const organizerDisputeAdjustments = orders.reduce((sum, order) => sum + Number(order.organizerDisputeAdjustment || 0), 0);
    return { orders, totalRevenue, totalTickets, totalOrders: orders.length, inventory,
      organizerDisputeAdjustments: +organizerDisputeAdjustments.toFixed(2) };
  }

  /**
   * Aggregate stats across ALL events owned by an organizer in a single SQL query.
   * Replaces N+1 of getEventSales() calls from the dashboard.
   */
  async getOrganizerStats(organizerId: string) {
    const cacheKey = `organizer:stats:${organizerId}`;
    const cached = await this.cache.get<any>(cacheKey);
    if (cached) return cached;

    const STRIPE_PERCENT = 0.029;
    const STRIPE_FIXED = 0.30;

    const since = new Date();
    since.setDate(since.getDate() - 13);
    since.setHours(0, 0, 0, 0);

    // Run aggregate queries in parallel — they are independent reads.
    const [result, dayRows, checkin, payoutResult] = await Promise.all([
      this.orderRepo
        .createQueryBuilder('o')
        .innerJoin('events', 'e', 'e.id = o."eventId"')
        .where('e."organizerId" = :organizerId', { organizerId })
        .andWhere('o.status = :status', { status: OrderStatus.PAID })
        .select('COALESCE(SUM(o.subtotal), 0)', 'totalRevenue')
        .addSelect('COALESCE(SUM(o.total), 0)', 'totalCharged')
        .addSelect('COALESCE(SUM(o."organizerProcessingAdjustment"), 0)', 'organizerProcessingAdjustments')
        .addSelect('COALESCE(SUM(o."organizerDisputeAdjustment"), 0)', 'organizerDisputeAdjustments')
        .addSelect(`COUNT(CASE WHEN LOWER(COALESCE(o."paymentMethodType", '')) = 'klarna' AND COALESCE(o."stripeFeeReconciliationStatus", 'pending') <> 'reconciled' THEN 1 END)`, 'pendingFeeReconciliations')
        .addSelect('COALESCE(SUM(o."ticketCount"), 0)', 'totalTickets')
        .addSelect('COUNT(o.id)', 'totalOrders')
        .getRawOne(),
      this.orderRepo
        .createQueryBuilder('o')
        .innerJoin('events', 'e', 'e.id = o."eventId"')
        .where('e."organizerId" = :organizerId', { organizerId })
        .andWhere('o.status = :status', { status: OrderStatus.PAID })
        .andWhere('COALESCE(o."paidAt", o."createdAt") >= :since', { since })
        .select(`TO_CHAR(COALESCE(o."paidAt", o."createdAt"), 'YYYY-MM-DD')`, 'date')
        .addSelect('COUNT(o.id)', 'orders')
        .addSelect('COALESCE(SUM(o."ticketCount"), 0)', 'tickets')
        .addSelect('COALESCE(SUM(o.subtotal), 0)', 'revenue')
        .groupBy('date')
        .orderBy('date', 'ASC')
        .getRawMany(),
      this.ticketRepo
        .createQueryBuilder('t')
        .innerJoin('events', 'e', 'e.id = t."eventId"')
        .where('e."organizerId" = :organizerId', { organizerId })
        .select(`COUNT(CASE WHEN t.status = 'used' THEN 1 END)`, 'scanned')
        .addSelect(`COUNT(CASE WHEN t.status = 'active' THEN 1 END)`, 'pending')
        .getRawOne(),
      this.organizerPayoutRepo
        .createQueryBuilder('payout')
        .where('payout."organizerUserId" = :organizerId', { organizerId })
        .select('COALESCE(SUM(payout.amount), 0)', 'organizerPaid')
        .getRawOne(),
    ]);

    const totalRevenue = Number(result?.totalRevenue) || 0;
    const totalCharged = Number(result?.totalCharged) || 0;
    const totalOrders = Number(result?.totalOrders) || 0;
    const organizerProcessingAdjustments = Number(result?.organizerProcessingAdjustments) || 0;
    const organizerDisputeAdjustments = Number(result?.organizerDisputeAdjustments) || 0;
    const organizerPaid = Number(payoutResult?.organizerPaid) || 0;
    const organizerBalance = +(totalRevenue - organizerProcessingAdjustments - organizerDisputeAdjustments - organizerPaid).toFixed(2);
    const organizerPending = Math.max(
      0,
      organizerBalance,
    );
    const serviceFees = Math.max(0, +(totalCharged - totalRevenue).toFixed(2));
    const stripeFees = totalCharged > 0
      ? +(totalCharged * STRIPE_PERCENT + totalOrders * STRIPE_FIXED).toFixed(2)
      : 0;

    const stats = {
      totalRevenue,
      totalCharged,
      serviceFees,
      stripeFees,
      organizerProcessingAdjustments,
      organizerDisputeAdjustments,
      organizerRecoverable: Math.max(0, -organizerBalance),
      organizerPaid: +organizerPaid.toFixed(2),
      organizerPending,
      pendingFeeReconciliations: Number(result?.pendingFeeReconciliations) || 0,
      stripePercent: STRIPE_PERCENT,
      stripeFixed: STRIPE_FIXED,
      totalTickets: Number(result?.totalTickets) || 0,
      totalOrders,
      scannedTickets: Number(checkin?.scanned) || 0,
      pendingTickets: Number(checkin?.pending) || 0,
      salesByDay: dayRows.map((r) => ({
        date: r.date,
        orders: Number(r.orders) || 0,
        tickets: Number(r.tickets) || 0,
        revenue: Number(r.revenue) || 0,
      })),
    };
    await this.cache.set(cacheKey, stats, 30_000);
    return stats;
  }

  /**
   * Retrieves list of attendees for an event.
   */
  async getEventAttendees(eventId: string, user: { id: string; role?: string }) {
    await this.assertEventAccess(eventId, user);
    return this.ticketRepo.find({
      where: { eventId },
      relations: ['user'],
      order: { createdAt: 'ASC' },
    });
  }

  async getEventSeatHolds(eventId: string, user: { id: string; role?: string }) {
    await this.assertEventAccess(eventId, user);
    const now = new Date();
    const seats = await this.seatRepo.createQueryBuilder('seat')
      .innerJoinAndSelect('seat.section', 'section')
      .where('section.eventId = :eventId', { eventId })
      .andWhere('seat.status = :status', { status: SeatStatus.LOCKED })
      .andWhere('seat.lockExpiresAt > :now', { now })
      .andWhere('seat.lockedBy IS NOT NULL')
      .getMany();
    const userIds = [...new Set(seats.map((seat) => seat.lockedBy))];
    if (!userIds.length) return [];
    const users = await this.eventRepo.manager.find(User, {
      where: { id: In(userIds) },
      select: ['id', 'firstName', 'lastName'],
    });
    const names = new Map(users.map((holder) => [holder.id, `${holder.firstName || ''} ${holder.lastName || ''}`.trim()]));
    return seats.map((seat) => ({
      seatId: seat.id,
      holderName: names.get(seat.lockedBy) || '',
    }));
  }

  /**
   * Permanently revokes admin-selected tickets while moving their seats to
   * the requested inventory state in the same database transaction.
   */
  async revokeEventTickets(
    eventId: string,
    dto: RevokeTicketsDto,
    user: { id: string; role?: string },
  ) {
    const requestedIds = [...new Set(dto.ticketIds)];

    const result = await this.orderRepo.manager.transaction(async (manager) => {
      const eventRepository = manager.getRepository(Event);
      const ticketRepository = manager.getRepository(Ticket);
      const seatRepository = manager.getRepository(Seat);
      const sectionRepository = manager.getRepository(VenueSection);
      const revocationRepository = manager.getRepository(TicketRevocation);

      const event = await eventRepository
        .createQueryBuilder('event')
        .setLock('pessimistic_write')
        .where('event.id = :eventId', { eventId })
        .getOne();
      if (!event) throw new NotFoundException('Evento no encontrado');
      if (user.role !== UserRole.ADMIN) {
        throw new ForbiddenException('No tienes permiso para revocar entradas de este evento');
      }

      const tickets = await ticketRepository
        .createQueryBuilder('ticket')
        .setLock('pessimistic_write')
        .where('ticket.eventId = :eventId', { eventId })
        .andWhere('ticket.id IN (:...requestedIds)', { requestedIds })
        .orderBy('ticket.id', 'ASC')
        .getMany();
      if (tickets.length !== requestedIds.length) {
        throw new NotFoundException('Una o más entradas no pertenecen a este evento');
      }
      if (tickets.some((ticket) => ticket.status === TicketStatus.CANCELLED)) {
        throw new BadRequestException('Una entrada cancelada no se puede revocar');
      }

      const ticketsToRevoke = tickets.filter((ticket) => ticket.status !== TicketStatus.REVOKED);
      if (ticketsToRevoke.length === 0) {
        return {
          alreadyRevoked: true,
          revoked: 0,
          affectedUserIds: [] as string[],
          seats: [] as Seat[],
          seatAction: dto.seatAction,
        };
      }
      if (dto.seatAction === TicketRevocationSeatAction.RELEASE && ticketsToRevoke.some((ticket) => ticket.status === TicketStatus.USED)) {
        throw new BadRequestException('No se pueden liberar sillas de entradas que ya fueron escaneadas');
      }

      const seatIds = [...new Set(ticketsToRevoke.map((ticket) => ticket.seatId).filter(Boolean))] as string[];
      const seats = seatIds.length > 0
        ? await seatRepository
          .createQueryBuilder('seat')
          .setLock('pessimistic_write')
          .where('seat.id IN (:...seatIds)', { seatIds })
          .orderBy('seat.id', 'ASC')
          .getMany()
        : [];
      if (seats.length !== seatIds.length) {
        throw new NotFoundException('No se encontraron todas las sillas de las entradas seleccionadas');
      }

      const sectionIds = [...new Set(seats.map((seat) => seat.sectionId))];
      const sections = sectionIds.length > 0
        ? await sectionRepository
          .createQueryBuilder('section')
          .setLock('pessimistic_write')
          .where('section.id IN (:...sectionIds)', { sectionIds })
          .orderBy('section.id', 'ASC')
          .getMany()
        : [];
      if (sections.length !== sectionIds.length) {
        throw new NotFoundException('No se encontraron todas las secciones de las sillas seleccionadas');
      }
      const tableSectionIds = sections.filter((section) => section.sectionType === 'table').map((section) => section.id);
      if (dto.seatAction === TicketRevocationSeatAction.RELEASE && tableSectionIds.length > 0) {
        const activeTableTickets = await ticketRepository
          .createQueryBuilder('ticket')
          .setLock('pessimistic_write')
          .where('ticket.eventId = :eventId', { eventId })
          .andWhere('ticket.sectionId IN (:...tableSectionIds)', { tableSectionIds })
          .andWhere('ticket.status IN (:...statuses)', { statuses: [TicketStatus.ACTIVE, TicketStatus.USED] })
          .orderBy('ticket.id', 'ASC')
          .getMany();
        const selectedIds = new Set(ticketsToRevoke.map((ticket) => ticket.id));
        if (activeTableTickets.some((ticket) => !selectedIds.has(ticket.id))) {
          throw new BadRequestException('Selecciona todas las entradas vigentes de la mesa para liberarla');
        }
      }
      const sectionById = new Map(sections.map((section) => [section.id, section]));
      for (const seat of seats) seat.section = sectionById.get(seat.sectionId)!;

      for (const ticket of ticketsToRevoke) ticket.status = TicketStatus.REVOKED;
      for (const seat of seats) {
        seat.status = dto.seatAction === TicketRevocationSeatAction.BLOCK
          ? SeatStatus.LOCKED
          : SeatStatus.AVAILABLE;
        seat.lockedBy = dto.seatAction === TicketRevocationSeatAction.BLOCK ? user.id : null as any;
        seat.lockExpiresAt = null;
      }

      await ticketRepository.save(ticketsToRevoke);
      if (seats.length > 0) {
        await seatRepository.save(seats);
        await this.synchronizePermanentBlockMapState(
          seats,
          dto.seatAction === TicketRevocationSeatAction.BLOCK,
          sectionRepository,
        );
      }

      const audit = revocationRepository.create({
        eventId,
        revokedByUserId: user.id,
        seatAction: dto.seatAction,
        reason: dto.reason.trim(),
        ticketIds: ticketsToRevoke.map((ticket) => ticket.id),
        ticketCodes: ticketsToRevoke.map((ticket) => ticket.ticketCode),
        seatIds,
      });
      await revocationRepository.save(audit);

      return {
        alreadyRevoked: false,
        revoked: ticketsToRevoke.length,
        affectedUserIds: [...new Set(ticketsToRevoke.map((ticket) => ticket.userId))],
        seats,
        seatAction: dto.seatAction,
        auditId: audit.id,
      };
    });

    await Promise.all([
      this.invalidateSeatMapCaches(result.seats),
      ...result.affectedUserIds.map((userId) => this.invalidateUserPurchasesCache(userId)),
    ]);

    return {
      success: true,
      alreadyRevoked: result.alreadyRevoked,
      revoked: result.revoked,
      affectedSeats: result.seats.length,
      seatAction: result.seatAction,
      auditId: result.auditId,
    };
  }

  /**
   * Gate search — find an event's tickets by attendee name, email, table/section
   * or code, GROUPED BY buyer. Used at the door when a QR can't be scanned: staff
   * search a person, see all the tickets that person bought, then open a ticket.
   */
  async searchEventTicketsGrouped(
    eventId: string,
    query: string,
    user: { id: string; role?: string },
  ) {
    await this.assertEventAccess(eventId, user);
    const q = (query || '').trim();
    if (q.length < 2) return [];

    // First find people, then load ALL their event tickets. A ticket/code match
    // and the result limit must never turn into an incorrect remaining balance.
    const normalize = (field: string) => `TRANSLATE(LOWER(${field}), 'áéíóúüñ', 'aeiouun')`;
    const like = `%${q.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')}%`;
    const buyers = await this.ticketRepo.createQueryBuilder('ticket')
      .leftJoin('ticket.user', 'user')
      .select('ticket.userId', 'buyerId').distinct(true)
      .where('ticket.eventId = :eventId', { eventId })
      .andWhere(`(${normalize("COALESCE(user.firstName, '') || ' ' || COALESCE(user.lastName, '')")} LIKE :like
        OR LOWER(user.email) LIKE :like OR ${normalize('ticket.sectionName')} LIKE :like
        OR LOWER(ticket.ticketCode) LIKE :like)`, { like })
      .orderBy('ticket.userId', 'ASC').limit(30).getRawMany();
    if (!buyers.length) return [];
    const tickets = await this.ticketRepo.find({
      where: { eventId, userId: In(buyers.map((buyer) => buyer.buyerId)) },
      relations: ['user'], order: { createdAt: 'ASC', id: 'ASC' },
      select: {
        id: true, userId: true, ticketCode: true, status: true, seatId: true, sectionId: true,
        sectionName: true, rowLabel: true, seatNumber: true, price: true,
        usedAt: true, usedBy: true, admissionMethod: true,
        user: { id: true, firstName: true, lastName: true, email: true },
      },
    });

    // Group all matching tickets by buyer (by user id, falling back to email).
    const groups = new Map<string, {
      buyerId: string;
      name: string;
      email: string;
      ticketCount: number;
      scannedCount: number;
      availableCount: number;
      unavailableCount: number;
      tickets: { ticketCode: string; status: string; seat: string; seatId: string | null; sectionId: string | null; price: number; sectionName: string; usedAt: Date | null; usedBy: string | null; admissionMethod: string | null }[];
    }>();

    for (const ticket of tickets) {
      const u = ticket.user;
      const key = u?.id || u?.email || ticket.ticketCode;
      const name = [u?.firstName, u?.lastName].filter(Boolean).join(' ').trim() || u?.email || 'Invitado';
      const seat = [ticket.sectionName, ticket.rowLabel, ticket.seatNumber].filter(Boolean).join(' · ') || 'General';
      if (!groups.has(key)) {
        groups.set(key, { buyerId: key, name, email: u?.email ? this.maskDeliveryRecipient('email', u.email) : '', ticketCount: 0, scannedCount: 0, availableCount: 0, unavailableCount: 0, tickets: [] });
      }
      const g = groups.get(key)!;
      g.ticketCount += 1;
      if (ticket.status === TicketStatus.USED) g.scannedCount += 1;
      if (ticket.status === TicketStatus.ACTIVE) g.availableCount += 1;
      if (ticket.status === TicketStatus.CANCELLED || ticket.status === TicketStatus.REVOKED) g.unavailableCount += 1;
      g.tickets.push({ ticketCode: ticket.ticketCode, status: ticket.status, seat, seatId: ticket.seatId, sectionId: ticket.sectionId, price: Number(ticket.price), sectionName: ticket.sectionName, usedAt: ticket.usedAt, usedBy: ticket.usedBy, admissionMethod: ticket.admissionMethod });
    }

    return Array.from(groups.values()).slice(0, 30);
  }

  /**
   * Legacy flat (non-grouped) gate search — kept for any caller that still wants
   * a flat list of tickets by name / email / code.
   */
  async searchEventTickets(
    eventId: string,
    query: string,
    user: { id: string; role?: string },
  ) {
    await this.assertEventAccess(eventId, user);
    const q = (query || '').trim();
    if (q.length < 2) return [];

    const like = `%${q.toLowerCase()}%`;
    const tickets = await this.ticketRepo
      .createQueryBuilder('ticket')
      .leftJoinAndSelect('ticket.user', 'user')
      .where('ticket.eventId = :eventId', { eventId })
      .andWhere(
        `(
          LOWER(user.firstName) LIKE :like OR
          LOWER(user.lastName) LIKE :like OR
          LOWER(user.firstName || ' ' || user.lastName) LIKE :like OR
          LOWER(user.email) LIKE :like OR
          LOWER(ticket.sectionName) LIKE :like OR
          LOWER(ticket.ticketCode) LIKE :like
        )`,
        { like },
      )
      .orderBy('ticket.createdAt', 'ASC')
      .limit(25)
      .getMany();

    // Return only what the gate needs (no buyer PII beyond name/email).
    return tickets.map((ticket) => {
      const u = ticket.user;
      const name = [u?.firstName, u?.lastName].filter(Boolean).join(' ').trim() || u?.email || 'Invitado';
      const seat = [ticket.sectionName, ticket.rowLabel, ticket.seatNumber].filter(Boolean).join(' · ');
      return {
        ticketCode: ticket.ticketCode,
        status: ticket.status,
        name,
        email: u?.email || '',
        seat: seat || 'General',
      };
    });
  }

  /**
   * Finds a detailed order by ID.
   */
  async getOrderById(orderId: string, user?: any) {
    const order = await this.orderRepo.findOne({
      where: { id: orderId },
      relations: ['event', 'user'],
    });
    if (!order) throw new NotFoundException('Order not found');

    // The event owner needs the same receipt visibility as the administrator
    // for every ticket issued for their own event, including complimentary
    // orders. Keep this scoped to the order's event; organizers never gain
    // access to receipts from another event.
    const isOwner = order.userId === user?.id;
    const isEventOrganizer = order.event?.organizerId === user?.id;
    const isAdmin = user?.role === UserRole.ADMIN;
    if (user && !isOwner && !isEventOrganizer && !isAdmin) {
      throw new ForbiddenException('No tienes permiso para ver este recibo');
    }

    const tickets = await this.ticketRepo.find({
      where: { orderId },
      order: { createdAt: 'ASC' },
    });

    const courtesyMetadata = this.getCourtesyMetadata(order);
    const courtesyRecipientName = courtesyMetadata?.recipientName || null;

    return {
      ...order,
      tickets,
      isCourtesy: order.salesChannel === 'complimentary',
      courtesyRecipientName,
      courtesyType: courtesyMetadata?.courtesyType || null,
      courtesyNote: courtesyMetadata?.note || '',
    };
  }

  /**
   * Organizer tool to manually block/unblock a seat (e.g., for physical sale or guest list).
   */
  private async synchronizePermanentBlockMapState(
    seats: Seat[],
    blocked: boolean,
    sectionRepository: Repository<VenueSection> = this.sectionRepo,
  ) {
    const sectionsById = new Map<string, VenueSection>();

    for (const seat of seats) {
      if (seat.section) sectionsById.set(seat.section.id, seat.section);
    }

    for (const section of sectionsById.values()) {
      let config: Record<string, any> = {};
      try {
        config = section.seatsConfig ? JSON.parse(section.seatsConfig) : {};
      } catch {
        // Never replace a malformed saved layout with an empty map. Throwing
        // rolls the whole transaction back, keeping visual and inventory state
        // together until the map itself is repaired.
        throw new BadRequestException('La configuración del mapa no es válida para actualizar bloqueos.');
      }

      for (const seat of seats.filter((item) => item.sectionId === section.id)) {
        const key = section.sectionType === 'table'
          ? `seat-${seat.seatNumber}`
          : `${seat.rowLabel}-${seat.seatNumber}`;
        const override = { ...(config[key] || {}) };

        if (blocked) {
          config[key] = { ...override, reserved: true, status: 'reserved' };
          continue;
        }

        delete override.reserved;
        if (override.status === 'reserved') delete override.status;
        if (Object.keys(override).length === 0) delete config[key];
        else config[key] = override;
      }

      section.seatsConfig = JSON.stringify(config);
    }

    if (sectionsById.size > 0) {
      await sectionRepository.save([...sectionsById.values()]);
    }
  }

  private async invalidateSeatMapCaches(seats: Seat[]) {
    const eventIds = new Set(
      seats.map((seat) => seat.section?.eventId || seat.section?.event?.id).filter(Boolean),
    );
    await Promise.all([...eventIds].map((eventId) => this.cache.del(`event:seatmap:${eventId}`)));
  }

  async toggleBlockSeat(seatId: string, userId: string) {
    const seat = await this.seatRepo.findOne({ where: { id: seatId }, relations: ['section', 'section.event'] });
    if (!seat) throw new NotFoundException('Seat not found');
    
    // Authorization check
    if (seat.section.event.organizerId !== userId) {
      const user = await this.eventRepo.manager.findOne('User' as any, { where: { id: userId } }) as any;
      if (user?.role !== 'admin') {
        throw new ForbiddenException('No permission to block seats for this event');
      }
    }

    if (seat.status === SeatStatus.SOLD) {
      throw new BadRequestException('Seat is already sold and cannot be blocked');
    }

    if (seat.status === SeatStatus.LOCKED && !seat.lockExpiresAt) {
      // Release permanent lock
      seat.status = SeatStatus.AVAILABLE;
      seat.lockedBy = null as any;
      seat.lockExpiresAt = null as any;
    } else {
      // Apply permanent lock (null expiry)
      seat.status = SeatStatus.LOCKED;
      seat.lockedBy = userId;
      seat.lockExpiresAt = null as any;
    }

    await this.seatRepo.manager.transaction(async (manager) => {
      await manager.getRepository(Seat).save(seat);
      await this.synchronizePermanentBlockMapState(
        [seat],
        seat.status === SeatStatus.LOCKED,
        manager.getRepository(VenueSection),
      );
    });
    await this.invalidateSeatMapCaches([seat]);
    return { status: seat.status, message: seat.status === SeatStatus.LOCKED ? 'Seat blocked permanently' : 'Seat unblocked' };
  }

  async setBlockSeats(seatIds: string[], blocked: boolean, userId: string) {
    const uniqueSeatIds = Array.from(new Set((seatIds || []).filter(Boolean)));
    if (uniqueSeatIds.length === 0) {
      throw new BadRequestException('No seats selected');
    }

    const seats = await this.seatRepo.find({
      where: { id: In(uniqueSeatIds) },
      relations: ['section', 'section.event'],
    });

    if (seats.length !== uniqueSeatIds.length) {
      throw new NotFoundException('Some seats were not found');
    }

    const user = await this.eventRepo.manager.findOne('User' as any, { where: { id: userId } }) as any;
    for (const seat of seats) {
      if (seat.section.event.organizerId !== userId && user?.role !== 'admin') {
        throw new ForbiddenException('No permission to block seats for this event');
      }
      if (seat.status === SeatStatus.SOLD) {
        throw new BadRequestException('One or more seats are already sold and cannot be blocked');
      }
    }

    // A permanent organizer block has two representations: the inventory row
    // and the saved venue-map override. Update both together so the customer
    // map, organizer map, blocked count and invitation screen cannot drift.
    const seatsToUpdate = blocked
      ? seats
      : seats.filter((seat) => seat.status === SeatStatus.LOCKED && !seat.lockExpiresAt);

    if (seatsToUpdate.length === 0) return { updated: 0, blocked };

    for (const seat of seatsToUpdate) {
      seat.status = blocked ? SeatStatus.LOCKED : SeatStatus.AVAILABLE;
      seat.lockedBy = blocked ? userId : null as any;
      seat.lockExpiresAt = null as any;
    }

    await this.seatRepo.manager.transaction(async (manager) => {
      await manager.getRepository(Seat).save(seatsToUpdate);
      await this.synchronizePermanentBlockMapState(
        seatsToUpdate,
        blocked,
        manager.getRepository(VenueSection),
      );
    });
    await this.invalidateSeatMapCaches(seatsToUpdate);

    return { updated: seatsToUpdate.length, blocked };
  }

  /**
   * Organizer tool to issue complimentary tickets for assigned seats or a
   * general-admission section. The $0 order is an operational record only and
   * is explicitly separated from revenue through its sales channel.
   */
  async issueFreeTickets(eventId: string, dto: IssueCourtesyTicketsDto, organizerId: string) {
    const email = dto.email.trim().toLowerCase();
    const name = dto.name.trim();
    const courtesyType = dto.courtesyType || 'courtesy';
    const note = dto.note?.trim() || '';
    const uniqueSeatIds = Array.from(new Set((dto.seatIds || []).filter(Boolean)));
    const hasSeatSelection = uniqueSeatIds.length > 0;
    const hasGeneralSelection = !!dto.sectionId || dto.quantity !== undefined;

    if (hasSeatSelection === hasGeneralSelection) {
      throw new BadRequestException('Selecciona sillas o una sección general, pero no ambas opciones');
    }
    if (!name || !isValidEmailFormat(email)) {
      throw new BadRequestException('Ingresa un nombre y correo electrónico válidos');
    }

    const event = await this.eventRepo.findOne({ where: { id: eventId }, relations: ['organizer'] });
    if (!event) throw new NotFoundException('Event not found');
    
    // Permission validation
    if (event.organizerId !== organizerId) {
      const user = await this.eventRepo.manager.findOne('User' as any, { where: { id: organizerId } }) as any;
      if (user?.role !== 'admin') {
        throw new ForbiddenException('No permission to issue invitations for this event');
      }
    }

    // Identify or provision the recipient user. This reuses the same client
    // account that receives ordinary tickets when the email already exists.
    let recipientUser = await this.eventRepo.manager.findOne('User' as any, { where: { email } }) as any;
    if (!recipientUser) {
      const [firstName, ...lastNameParts] = name.split(' ');
      const lastName = lastNameParts.join(' ') || 'Guest';
      const username = `inv_${nanoid(6)}`;
      recipientUser = this.eventRepo.manager.create('User' as any, {
        firstName,
        lastName,
        email,
        username,
        role: 'client',
        isActive: true,
        createdAt: new Date().toISOString(),
      });
      await this.eventRepo.manager.save(recipientUser);
    }

    let invitationSeats: Seat[] = [];
    let createdTickets: Ticket[] = [];
    let orderId = '';
    const rawAppUrl = this.configService.get('APP_URL') || 'http://localhost:3000';
    const appUrl = (rawAppUrl.startsWith('http://') || rawAppUrl.startsWith('https://')) 
      ? rawAppUrl 
      : `https://${rawAppUrl}`;

    if (hasSeatSelection) {
      invitationSeats = await this.seatRepo.find({
        where: { id: In(uniqueSeatIds) },
        relations: ['section'],
      });
      if (invitationSeats.length !== uniqueSeatIds.length) {
        throw new NotFoundException('Uno o más asientos no existen');
      }
      if (invitationSeats.some((seat) => seat.section?.eventId !== eventId)) {
        throw new BadRequestException('Todos los asientos deben pertenecer a este evento');
      }
      if (invitationSeats.some((seat) => seat.status === SeatStatus.SOLD)) {
        throw new BadRequestException('Uno o más asientos ya fueron vendidos y no pueden enviarse como cortesía');
      }

      const existingInvitation = await this.ticketRepo
        .createQueryBuilder('ticket')
        .innerJoin(Order, 'purchaseOrder', 'purchaseOrder.id = ticket.orderId')
        .where('ticket.eventId = :eventId', { eventId })
        .andWhere('ticket.seatId IN (:...seatIds)', { seatIds: uniqueSeatIds })
        .andWhere('ticket.status IN (:...statuses)', { statuses: [TicketStatus.ACTIVE, TicketStatus.USED] })
        .andWhere('COALESCE(ticket.price, 0) = 0')
        .andWhere('purchaseOrder.status = :paidStatus', { paidStatus: OrderStatus.PAID })
        .andWhere('COALESCE(purchaseOrder.total, 0) = 0')
        .getOne();
      if (existingInvitation) {
        throw new BadRequestException('Uno o más asientos ya tienen una cortesía enviada');
      }

      const order = this.orderRepo.create({
        userId: recipientUser.id,
        eventId,
        subtotal: 0,
        lpFee: 0,
        processingFee: 0,
        total: 0,
        status: OrderStatus.PAID,
        paidAt: new Date(),
        ticketCount: uniqueSeatIds.length,
        salesChannel: 'complimentary',
        seatsData: JSON.stringify(invitationSeats.map((seat) => ({
          seatId: seat.id,
          sectionId: seat.sectionId,
          courtesyType,
          note,
          recipientName: name,
          issuedBy: organizerId,
        }))),
      });
      orderId = (await this.orderRepo.save(order)).id;

      for (const seat of invitationSeats) {
        seat.status = SeatStatus.LOCKED;
        seat.lockedBy = null as any;
        seat.lockExpiresAt = null as any;
        const ticketCode = nanoid(12).toUpperCase();
        const qrData = await QRCode.toDataURL(`${appUrl}/verify/${ticketCode}`);
        createdTickets.push(await this.ticketRepo.save(this.ticketRepo.create({
          ticketCode,
          orderId,
          eventId,
          userId: recipientUser.id,
          seatId: seat.id,
          sectionId: seat.sectionId,
          sectionName: seat.section.name,
          rowLabel: seat.rowLabel,
          seatNumber: seat.seatNumber,
          qrData,
          price: 0,
          status: TicketStatus.ACTIVE,
        })));
      }

      await this.seatRepo.manager.transaction(async (manager) => {
        await manager.getRepository(Seat).save(invitationSeats);
        await this.synchronizePermanentBlockMapState(
          invitationSeats,
          true,
          manager.getRepository(VenueSection),
        );
      });
      await this.invalidateSeatMapCaches(invitationSeats);
    } else {
      const quantity = Number(dto.quantity || 0);
      if (!dto.sectionId || !Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
        throw new BadRequestException('Selecciona una sección general y una cantidad válida');
      }

      const result = await this.orderRepo.manager.transaction(async (manager) => {
        const sectionRepo = manager.getRepository(VenueSection);
        const ticketRepo = manager.getRepository(Ticket);
        const orderRepo = manager.getRepository(Order);
        const section = await sectionRepo
          .createQueryBuilder('section')
          .setLock('pessimistic_write')
          .where('section.id = :sectionId', { sectionId: dto.sectionId })
          .andWhere('section.eventId = :eventId', { eventId })
          .getOne();
        if (!section) throw new NotFoundException('La sección seleccionada no existe');
        if (section.sectionType !== 'standing') {
          throw new BadRequestException('Las cortesías por cantidad solo están disponibles para entradas generales');
        }

        const issued = await ticketRepo.count({
          where: { sectionId: section.id, status: In([TicketStatus.ACTIVE, TicketStatus.USED]) },
        });
        const capacity = Math.max(Number(section.capacity || 0), Number(section.rows || 0) * Number(section.seatsPerRow || 0));
        if (capacity <= 0 || issued + quantity > capacity) {
          throw new BadRequestException(`No hay suficientes entradas disponibles. Quedan ${Math.max(capacity - issued, 0)}.`);
        }

        const order = await orderRepo.save(orderRepo.create({
          userId: recipientUser.id,
          eventId,
          subtotal: 0,
          lpFee: 0,
          processingFee: 0,
          total: 0,
          status: OrderStatus.PAID,
          paidAt: new Date(),
          ticketCount: quantity,
          salesChannel: 'complimentary',
          seatsData: JSON.stringify(Array.from({ length: quantity }, () => ({
            seatId: null,
            sectionId: section.id,
            courtesyType,
            note,
            recipientName: name,
            issuedBy: organizerId,
          }))),
        }));

        const tickets: Ticket[] = [];
        for (let index = 0; index < quantity; index += 1) {
          const ticketCode = nanoid(12).toUpperCase();
          const qrData = await QRCode.toDataURL(`${appUrl}/verify/${ticketCode}`);
          tickets.push(await ticketRepo.save(ticketRepo.create({
            ticketCode,
            orderId: order.id,
            eventId,
            userId: recipientUser.id,
            seatId: null,
            sectionId: section.id,
            sectionName: section.name,
            rowLabel: 'GA',
            seatNumber: null as any,
            qrData,
            price: 0,
            status: TicketStatus.ACTIVE,
          })));
        }
        return { orderId: order.id, tickets };
      });
      orderId = result.orderId;
      createdTickets = result.tickets;
    }

    await this.invalidateUserPurchasesCache(recipientUser.id);
    try { await this.cache.del(`organizer:stats:${event.organizerId}`); } catch { /* Courtesy is already persisted. */ }

    // Send the invitations via email to the recipient
    const ticketEmailParams = {
      venueName: event.venueName,
      venueAddress: event.venueAddress,
      eventDate: event.eventDate?.toString(),
      eventTimezone: event.eventTimezone,
      currency: event.currency || 'USD',
      subtotal: 0,
      lpFee: 0,
      processingFee: 0,
      total: 0,
      courtesyType,
      attendeeName: name,
      courtesyNote: note,
    };
    let emailSent = true;
    try {
      await this.mailService.sendTicketEmail(email, name, event.title, createdTickets, ticketEmailParams);
    } catch (e) {
      emailSent = false;
      console.error('Error sending free ticket email:', e);
    }

    // Send a copy to the organizer
    const organizerEmail = (event as any).organizer?.email;
    if (organizerEmail && organizerEmail !== email) {
      try {
        if (await this.notifications.isEnabled('ticket_copy_organizer')) {
          const organizerName = [(event as any).organizer?.firstName, (event as any).organizer?.lastName].filter(Boolean).join(' ') || 'Organizador';
          await this.mailService.sendTicketEmail(organizerEmail, organizerName, event.title, createdTickets, {
            ...ticketEmailParams,
            note: `Copia de las entradas enviadas a ${name} (${email})`,
          } as any);
        }
      } catch (e) {
        console.error('Error sending organizer copy email:', e);
      }
    }

    return { success: true, count: createdTickets.length, tickets: createdTickets, orderId, emailSent };
  }

  /**
   * Sends reminder emails to all active ticket holders for an event.
   * Only the event organizer or an admin can trigger this.
   */
  async sendEventReminder(
    eventId: string,
    organizerId: string,
    daysUntilEvent?: number,
    customMessage?: string,
  ) {
    const event = await this.eventRepo.findOne({ where: { id: eventId } });
    if (!event) throw new NotFoundException('Event not found');

    let days = daysUntilEvent;
    if (days === undefined || days === null) {
      const today = new Date();
      today.setHours(0, 0, 0, 0);

      const eventDateOnly = new Date(event.eventDate);
      eventDateOnly.setHours(0, 0, 0, 0);

      const timeDiff = eventDateOnly.getTime() - today.getTime();
      days = Math.ceil(timeDiff / (1000 * 3600 * 24));
    }

    // Authorization check
    if (event.organizerId !== organizerId) {
      const user = await this.eventRepo.manager.findOne('User' as any, { where: { id: organizerId } }) as any;
      if (user?.role !== 'admin') {
        throw new ForbiddenException('No permission to send reminders for this event');
      }
    }

    // Do not consume the scheduled reminder checkpoint while globally paused.
    await this.notifications.requireEnabled('attendee_reminder');

    // Get all active ticket holders with their user info
    const { In } = require('typeorm');
    const tickets = await this.ticketRepo.find({
      where: { eventId, status: In([TicketStatus.ACTIVE]) },
      relations: ['user'],
    });

    if (tickets.length === 0) {
      return { success: true, sent: 0, message: 'No active ticket holders found' };
    }

    // De-duplicate by email — send one email per unique attendee
    const seen = new Set<string>();
    const uniqueAttendees: any[] = [];
    for (const t of tickets) {
      if (t.user?.email && !seen.has(t.user.email)) {
        seen.add(t.user.email);
        uniqueAttendees.push(t.user);
      }
    }

    // Format event date for the email with time in the event's timezone
    const eventDateStr = event.eventDate && event.eventTimezone
      ? (() => {
          const date = new Date(event.eventDate);
          const tz = event.eventTimezone || 'UTC';
          const dayName = date.toLocaleDateString('es', { weekday: 'long', timeZone: tz });
          const dateStr = date.toLocaleDateString('es', { day: 'numeric', month: 'long', year: 'numeric', timeZone: tz });
          const timeStr = date.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: tz });
          const tzName = new Intl.DateTimeFormat('en', { timeZone: tz, timeZoneName: 'short' })
            .formatToParts(date)
            .find((p: any) => p.type === 'timeZoneName')?.value || '';
          return `${dayName}, ${dateStr} — ${timeStr} ${tzName}`;
        })()
      : '';

    let sent = 0;
    let errors = 0;
    for (const attendee of uniqueAttendees) {
      try {
        await this.mailService.sendReminderEmail(
          attendee.email,
          attendee.firstName || 'Asistente',
          event.title,
          eventDateStr,
          event.venueName || '',
          event.venueAddress || '',
          days,
          customMessage,
        );
        sent++;
      } catch (e) {
        console.error(`Reminder email failed for ${attendee.email}:`, e);
        errors++;
      }
    }

    return {
      success: true,
      sent,
      errors,
      total: uniqueAttendees.length,
      message: `Recordatorios enviados: ${sent}/${uniqueAttendees.length}`,
    };
  }

  /**
   * Saves the auto-reminder settings for an event.
   */
  async saveReminderSettings(
    eventId: string,
    organizerId: string,
    settings: { autoReminderEnabled: boolean; autoReminderDays: number; autoReminderMessage?: string }
  ) {
    const event = await this.eventRepo.findOne({ where: { id: eventId } });
    if (!event) throw new NotFoundException('Event not found');

    // Authorization check
    if (event.organizerId !== organizerId) {
      const user = await this.eventRepo.manager.findOne('User' as any, { where: { id: organizerId } }) as any;
      if (user?.role !== 'admin') {
        throw new ForbiddenException('No permission to update reminders for this event');
      }
    }

    event.autoReminderEnabled = settings.autoReminderEnabled;
    event.autoReminderDays = settings.autoReminderDays;
    event.autoReminderMessage = settings.autoReminderMessage || null;
    // Reset autoReminderSent if they are enabling it, so it can fire if the date is right
    if (settings.autoReminderEnabled) {
      event.autoReminderSent = false;
    }

    await this.eventRepo.save(event);

    return {
      success: true,
      message: 'Configuración de recordatorio guardada correctamente',
      event,
    };
  }

  private getAppUrl() {
    const configured = this.configService.get<string>('FRONTEND_URL') || this.configService.get<string>('APP_URL') || 'https://www.lpticket.com';
    const normalized = configured.startsWith('http://') || configured.startsWith('https://')
      ? configured.replace(/\/$/, '')
      : `https://${configured.replace(/\/$/, '')}`;
    return /railway\.app|render\.com|\/api$/i.test(normalized) ? 'https://www.lpticket.com' : normalized;
  }

  private formatEventDate(date: Date, timezone = 'UTC') {
    const tz = timezone || 'UTC';
    const eventDate = new Date(date);
    const day = eventDate.toLocaleDateString('es-US', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: tz,
    });
    const time = eventDate.toLocaleTimeString('es-US', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
      timeZone: tz,
    });
    const zone = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' })
      .formatToParts(eventDate)
      .find((part) => part.type === 'timeZoneName')?.value || '';
    return `${day}, ${time} ${zone}`.trim();
  }

  private csvCell(value: any) {
    const text = String(value ?? '').replace(/"/g, '""');
    return `"${text}"`;
  }

  private ticketLocation(ticket: Ticket) {
    const section = String(ticket.sectionName || '').trim();
    const row = String(ticket.rowLabel || '').trim();
    const seat = ticket.seatNumber !== null && ticket.seatNumber !== undefined ? String(ticket.seatNumber) : '';
    if (/^(mesa|table)\b/i.test(section)) return [section, seat ? `Silla ${seat}` : ''].filter(Boolean).join(' - ');
    if (/^(mesa|table)\b/i.test(row)) return [`Mesa ${row.replace(/^(mesa|table)\s*/i, '')}`, seat ? `Silla ${seat}` : ''].filter(Boolean).join(' - ');
    if (/^\d+$/.test(section) && seat) return `Mesa ${section} - Silla ${seat}`;
    if (row === 'GA') return section || 'Entrada general';
    return [section, row ? `Fila ${row}` : '', seat ? `Asiento ${seat}` : ''].filter(Boolean).join(' · ') || 'Entrada general';
  }

  private buildAttendeeCsv(event: Event, tickets: Ticket[]) {
    const header = ['Evento', 'Nombre', 'Email', 'Telefono', 'Ticket Code', 'Ubicacion', 'Seccion', 'Fila/Mesa', 'Asiento/Silla', 'Estado', 'Precio', 'Order ID', 'Fecha Compra'];
    const rows = tickets.map((ticket) => {
      const user: any = ticket.user || {};
      const order: any = ticket.order || {};
      const name = [user.firstName, user.lastName].filter(Boolean).join(' ') || user.username || user.email || 'Invitado';
      return [
        event.title,
        name,
        user.email || '',
        user.phone || '',
        ticket.ticketCode,
        this.ticketLocation(ticket),
        ticket.sectionName || '',
        ticket.rowLabel || '',
        ticket.seatNumber ?? '',
        ticket.status,
        Number(ticket.price || 0).toFixed(2),
        ticket.orderId,
        order.paidAt || order.createdAt || ticket.createdAt,
      ];
    });
    return [header, ...rows].map((row) => row.map((cell) => this.csvCell(cell)).join(',')).join('\n');
  }

  private async buildPostEventReport(event: Event) {
    const [orders, tickets, permanentlyBlockedSeats] = await Promise.all([
      this.orderRepo.find({
        where: { eventId: event.id, status: OrderStatus.PAID },
        relations: ['user'],
        order: { paidAt: 'ASC', createdAt: 'ASC' },
      }),
      this.ticketRepo.find({
        where: { eventId: event.id },
        relations: ['user', 'order'],
        order: { createdAt: 'ASC' },
      }),
      this.seatRepo
        .createQueryBuilder('seat')
        .innerJoin('seat.section', 'section')
        .where('section.eventId = :eventId', { eventId: event.id })
        .andWhere('seat.status = :status', { status: SeatStatus.LOCKED })
        .getCount(),
    ]);

    const paidOrderIds = new Set(orders.map((order) => order.id));
    const paidTickets = tickets.filter((ticket) => paidOrderIds.has(ticket.orderId) && ticket.status !== TicketStatus.CANCELLED);
    const paidAdmissionTickets = paidTickets.filter((ticket) => Number(ticket.price || 0) > 0);
    const noRevenueTickets = paidTickets.filter((ticket) => Number(ticket.price || 0) <= 0).length;
    const blockedTickets = permanentlyBlockedSeats + noRevenueTickets;
    const paidTicketsByOrderId = paidAdmissionTickets.reduce<Record<string, number>>((acc, ticket) => {
      acc[ticket.orderId] = (acc[ticket.orderId] || 0) + 1;
      return acc;
    }, {});
    const totalOrders = orders.length;
    const ticketRevenue = orders.reduce((sum, order) => sum + Number(order.subtotal || 0), 0);
    const lpFees = orders.reduce((sum, order) => sum + Number(order.lpFee || 0), 0);
    const processingFees = orders.reduce((sum, order) => sum + Number(order.processingFee || 0), 0);
    const grossSales = orders.reduce((sum, order) => sum + Number(order.total || 0), 0);
    const scannedTickets = paidAdmissionTickets.filter((ticket) => ticket.status === TicketStatus.USED).length;
    const pendingTickets = paidAdmissionTickets.filter((ticket) => ticket.status === TicketStatus.ACTIVE).length;
    const totalTickets = paidAdmissionTickets.length;
    const scanRate = totalTickets > 0 ? Math.round((scannedTickets / totalTickets) * 100) : 0;
    const averageOrder = totalOrders > 0 ? grossSales / totalOrders : 0;
    const currency = event.currency || 'USD';

    const sectionMap = new Map<string, { name: string; tickets: number; revenue: number }>();
    paidAdmissionTickets.forEach((ticket) => {
      const name = String(ticket.sectionName || '').trim() || 'General';
      const current = sectionMap.get(name) || { name, tickets: 0, revenue: 0 };
      current.tickets += 1;
      current.revenue += Number(ticket.price || 0);
      sectionMap.set(name, current);
    });
    const topSections = Array.from(sectionMap.values()).sort((a, b) => b.revenue - a.revenue);

    const salesByDayMap = new Map<string, { date: string; orders: number; tickets: number; revenue: number }>();
    orders.forEach((order) => {
      const date = new Date(order.paidAt || order.createdAt).toLocaleDateString('es-US', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        timeZone: event.eventTimezone || 'UTC',
      });
      const current = salesByDayMap.get(date) || { date, orders: 0, tickets: 0, revenue: 0 };
      current.orders += 1;
      current.tickets += paidTicketsByOrderId[order.id] || 0;
      current.revenue += Number(order.subtotal || 0);
      salesByDayMap.set(date, current);
    });

    const codeMap = new Map<string, { code: string; orders: number; tickets: number; revenue: number; commission: number }>();
    orders.filter((order) => order.specialCode).forEach((order) => {
      const code = String(order.specialCode || '').toUpperCase();
      const current = codeMap.get(code) || { code, orders: 0, tickets: 0, revenue: 0, commission: 0 };
      const ticketCount = paidTicketsByOrderId[order.id] || 0;
      current.orders += 1;
      current.tickets += ticketCount;
      current.revenue += Number(order.subtotal || 0);
      current.commission += ticketCount * Number(event.creatorCommission || 0);
      codeMap.set(code, current);
    });

    const organizer: any = event.organizer || {};
    const organizerName = [organizer.firstName, organizer.lastName].filter(Boolean).join(' ') || organizer.username || 'organizador';
    const appUrl = this.getAppUrl();
    return {
      organizerName,
      eventTitle: event.title,
      eventDateLabel: this.formatEventDate(event.eventDate, event.eventTimezone),
      venueLabel: [event.venueName, event.venueAddress].filter(Boolean).join(' — ') || 'Lugar por confirmar',
      flyerUrl: event.imageUrl || event.bannerImageUrl,
      reportUrl: `${appUrl}/organizer/events/${event.id}`,
      currency,
      totals: {
        grossSales,
        ticketRevenue,
        lpFees,
        processingFees,
        netEstimated: Math.round(Math.max(0, grossSales - lpFees - processingFees) * 100) / 100,
        totalOrders,
        totalTickets,
        blockedTickets,
        scannedTickets,
        pendingTickets,
        scanRate,
        averageOrder,
      },
      topSections,
      salesByDay: Array.from(salesByDayMap.values()),
      specialCodes: Array.from(codeMap.values()).sort((a, b) => b.revenue - a.revenue),
      csv: {
        filename: `lpticket-${event.slug || event.id}-asistentes.csv`,
        content: this.buildAttendeeCsv(event, paidTickets),
      },
    };
  }

  async getPostEventReportPreview(eventId: string) {
    const event = await this.eventRepo.findOne({ where: { id: eventId }, relations: ['organizer'] });
    if (!event) throw new NotFoundException('Evento no encontrado');
    const report = await this.buildPostEventReport(event);
    const organizer: any = event.organizer || {};
    return {
      defaultEmail: organizer.email || '',
      sentAt: event.postEventReportSentAt,
      report: {
        eventTitle: report.eventTitle,
        eventDateLabel: report.eventDateLabel,
        venueLabel: report.venueLabel,
        currency: report.currency,
        totals: report.totals,
        topSections: report.topSections.slice(0, 8),
        salesByDay: report.salesByDay.slice(-7),
        specialCodes: report.specialCodes.slice(0, 8),
      },
    };
  }

  async sendManualPostEventReport(eventId: string, overrideEmail?: string) {
    const event = await this.eventRepo.findOne({ where: { id: eventId }, relations: ['organizer'] });
    if (!event) throw new NotFoundException('Evento no encontrado');
    const organizer: any = event.organizer || {};
    const targetEmail = String(overrideEmail || organizer.email || '').trim();
    if (!targetEmail) throw new BadRequestException('Este evento no tiene correo destino');
    if (!isValidEmailFormat(targetEmail)) throw new BadRequestException('Correo inválido');

    const report = await this.buildPostEventReport(event);
    const sendInfo = await this.mailService.sendPostEventReportEmail(targetEmail, report);
    if (!sendInfo) throw new BadRequestException('No se pudo enviar el resumen');

    event.postEventReportSentAt = new Date();
    await this.eventRepo.save(event);
    return { success: true, email: targetEmail, sentAt: event.postEventReportSentAt, delivery: sendInfo };
  }

  /**
   * Cron Job to send automated email reminders for upcoming events.
   * Runs every 30 minutes to support both daily and hourly reminder triggers.
   */
  @Cron('0 */30 * * * *')
  async handleScheduledReminders() {
    if (!await this.notifications.isEnabled('attendee_reminder')) return;
    console.log('[Cron] Checking scheduled email reminders...');
    const events = await this.eventRepo.find({
      where: {
        autoReminderEnabled: true,
        autoReminderSent: false,
      },
    });

    for (const event of events) {
      try {
        if (event.autoReminderDays < 0) {
          // Hours mode (negative values represent hours)
          const now = new Date();
          const eventTime = new Date(event.eventDate);
          const hoursDifference = (eventTime.getTime() - now.getTime()) / (1000 * 3600);
          const targetHoursBefore = Math.abs(event.autoReminderDays);

          if (hoursDifference >= 0 && hoursDifference <= targetHoursBefore) {
            console.log(`[Cron] Triggering automatic hourly reminder for event: ${event.title} (${hoursDifference.toFixed(2)} hours left)`);
            await this.sendEventReminder(
              event.id,
              event.organizerId,
              event.autoReminderDays, // passes negative number representing hours
              event.autoReminderMessage || undefined,
            );
            event.autoReminderSent = true;
            await this.eventRepo.save(event);
            console.log(`[Cron] Successfully sent hourly reminder and marked event ${event.title} as completed.`);
          }
        } else {
          // Days mode (positive values represent days)
          const today = new Date();
          today.setHours(0, 0, 0, 0);

          const eventDateOnly = new Date(event.eventDate);
          eventDateOnly.setHours(0, 0, 0, 0);

          const timeDiff = eventDateOnly.getTime() - today.getTime();
          const daysUntilEvent = Math.ceil(timeDiff / (1000 * 3600 * 24));

          if (daysUntilEvent >= 0 && daysUntilEvent <= event.autoReminderDays) {
            const currentHour = new Date().getHours();
            if (currentHour >= 8) { // Only trigger daily reminder at or after 8:00 AM
              console.log(`[Cron] Triggering automatic daily reminder for event: ${event.title} (${daysUntilEvent} days left)`);
              await this.sendEventReminder(
                event.id,
                event.organizerId,
                daysUntilEvent,
                event.autoReminderMessage || undefined,
              );
              event.autoReminderSent = true;
              await this.eventRepo.save(event);
              console.log(`[Cron] Successfully sent daily reminder and marked event ${event.title} as completed.`);
            }
          }
        }
      } catch (err) {
        console.error(`[Cron] Error processing reminder for event ${event.id}:`, err);
      }
    }
  }
}
