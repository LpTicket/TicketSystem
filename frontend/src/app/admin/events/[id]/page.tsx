'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import {
  HiOutlineArrowLeft,
  HiOutlineCheckCircle,
  HiOutlineClipboardList,
  HiOutlineCurrencyDollar,
  HiOutlineExclamationCircle,
  HiOutlineTicket,
  HiOutlineUsers,
  HiOutlineX,
} from 'react-icons/hi';
import api from '@/lib/api';
import { useLang } from '@/context/LanguageContext';

type FinancialOrder = {
  id: string;
  paidAt: string;
  buyer: { id: string; firstName?: string; lastName?: string; email?: string } | null;
  expectedTickets: number;
  issuedTickets: number;
  extraIssuedTickets: number;
  subtotal: number;
  lpFee: number;
  processingFee: number;
  total: number;
  salesChannel: string | null;
  paymentMethodType: string | null;
  actualStripeFee: number | null;
  standardCardFee: number | null;
  organizerProcessingAdjustment: number;
  organizerDisputeAdjustment: number;
  stripeDisputes: Array<{ id: string; status: string; amount: number; evidenceDueBy: string | null }>;
  stripeFeeReconciliationStatus: string;
  ticketPrices: Record<string, number>;
};

type FinancialDetail = {
  event: {
    id: string;
    title: string;
    eventDate: string;
    eventTimezone?: string;
    venueName?: string;
    currency?: string;
    organizer?: { firstName?: string; lastName?: string; email?: string } | null;
  };
  summary: {
    expectedTickets: number;
    issuedTickets: number;
    extraIssuedTickets: number;
    missingTickets: number;
    cancelledTickets: number;
    scannedTickets: number;
    pendingTickets: number;
    lockedSeats: number;
    ticketRevenue: number;
    lpFees: number;
    processingFees: number;
    grossCharged: number;
    organizerPaid: number;
    organizerPending: number;
    organizerDisputeAdjustments: number;
    organizerRecoverable: number;
    organizerProcessingAdjustments: number;
    pendingFeeReconciliations: number;
  };
  organizerPayouts: Array<{
    id: string;
    amount: number;
    note: string | null;
    paidAt: string;
    recordedBy: { firstName?: string; lastName?: string; email?: string } | null;
  }>;
  sections: Array<{ name: string; issued: number; scanned: number; pending: number }>;
  orders: FinancialOrder[];
};

export default function AdminEventFinancialDetailPage() {
  const { lang } = useLang();
  const params = useParams<{ id: string }>();
  const eventId = Array.isArray(params?.id) ? params.id[0] : params?.id;
  const [detail, setDetail] = useState<FinancialDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showPayoutModal, setShowPayoutModal] = useState(false);
  const [payoutAmount, setPayoutAmount] = useState('');
  const [payoutNote, setPayoutNote] = useState('');
  const [payoutSaving, setPayoutSaving] = useState(false);
  const [payoutVerifying, setPayoutVerifying] = useState(false);
  const [payoutVerification, setPayoutVerification] = useState<{
    organizerPending: number; excludedTicketAmount: number; organizerRecoverable: number;
  } | null>(null);
  const [payoutError, setPayoutError] = useState('');
  const [disputesSyncing, setDisputesSyncing] = useState(false);
  const [disputesError, setDisputesError] = useState('');
  const [disputesMessage, setDisputesMessage] = useState('');

  useEffect(() => {
    if (!eventId) return;
    let active = true;
    setLoading(true);
    setError('');
    api.get(`/admin/events/${eventId}/financial-detail`)
      .then(({ data }) => {
        if (active) setDetail(data);
      })
      .catch((requestError: any) => {
        if (active) setError(requestError.response?.data?.message || (lang === 'es' ? 'No se pudo cargar el detalle financiero.' : 'Could not load the financial detail.'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [eventId, lang]);

  const currency = detail?.event.currency || 'USD';
  const money = (value: number) => new Intl.NumberFormat(lang === 'es' ? 'es-US' : 'en-US', {
    style: 'currency', currency, minimumFractionDigits: 2,
  }).format(Number(value || 0));
  const date = detail?.event.eventDate ? new Intl.DateTimeFormat(lang === 'es' ? 'es-US' : 'en-US', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: detail.event.eventTimezone || undefined,
  }).format(new Date(detail.event.eventDate)) : '';
  const organizer = detail?.event.organizer
    ? `${detail.event.organizer.firstName || ''} ${detail.event.organizer.lastName || ''}`.trim() || detail.event.organizer.email
    : '—';
  const discrepancy = detail ? detail.summary.extraIssuedTickets > 0 || detail.summary.missingTickets > 0 : false;

  const openPayoutModal = async () => {
    if (!detail || detail.summary.organizerPending <= 0 || detail.summary.pendingFeeReconciliations > 0) return;
    if (payoutVerifying || payoutSaving) return;
    setPayoutVerification(null);
    setPayoutAmount('');
    setPayoutNote('');
    setPayoutError('');
    setShowPayoutModal(true);
    setPayoutVerifying(true);
    try {
      const { data } = await api.post(`/admin/events/${eventId}/organizer-payout-verification`);
      setPayoutVerification(data);
      setPayoutAmount(Number(data.organizerPending).toFixed(2));
    } catch (requestError: any) {
      setPayoutError(requestError.response?.data?.message || (lang === 'es'
        ? 'Por verificar: no se pudo comprobar el saldo con Stripe.' : 'Verification required: could not check the Stripe balance.'));
    } finally {
      setPayoutVerifying(false);
    }
  };

  const syncDisputes = async () => {
    if (!eventId || disputesSyncing) return;
    setDisputesSyncing(true);
    setDisputesError('');
    setDisputesMessage('');
    try {
      const { data: result } = await api.post(`/admin/events/${eventId}/reconcile-disputes`);
      const { data } = await api.get(`/admin/events/${eventId}/financial-detail`);
      setDetail(data);
      setDisputesMessage(lang === 'es' ? `${result.updated} disputa(s) sincronizada(s).` : `${result.updated} dispute(s) synchronized.`);
    } catch (requestError: any) {
      setDisputesError(requestError.response?.data?.message || (lang === 'es' ? 'No se pudieron sincronizar las disputas.' : 'Could not synchronize disputes.'));
    } finally {
      setDisputesSyncing(false);
    }
  };

  const recordPayout = async () => {
    if (!eventId || !detail || !payoutVerification || payoutVerifying || payoutSaving) return;
    const amount = Number(payoutAmount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > payoutVerification.organizerPending) {
      setPayoutError(lang === 'es' ? 'Ingresa un monto válido.' : 'Enter a valid amount.');
      return;
    }
    setPayoutSaving(true);
    setPayoutError('');
    try {
      await api.post(`/admin/events/${eventId}/organizer-payouts`, { amount, note: payoutNote.trim() || undefined });
      const { data } = await api.get(`/admin/events/${eventId}/financial-detail`);
      setDetail(data);
      setShowPayoutModal(false);
    } catch (requestError: any) {
      setPayoutVerification(null);
      setPayoutError(requestError.response?.data?.message || (lang === 'es' ? 'No se pudo registrar el pago.' : 'Could not record the payout.'));
    } finally {
      setPayoutSaving(false);
    }
  };

  if (loading) {
    return <div className="premium-shell space-y-4 p-6 lg:p-8"><div className="h-8 w-64 animate-pulse rounded bg-slate-200" /><div className="grid grid-cols-1 gap-4 sm:grid-cols-3"><div className="h-28 animate-pulse rounded-2xl bg-slate-100" /><div className="h-28 animate-pulse rounded-2xl bg-slate-100" /><div className="h-28 animate-pulse rounded-2xl bg-slate-100" /></div></div>;
  }

  if (error || !detail) {
    return <div className="premium-shell p-6 lg:p-8"><Link href="/admin/events" className="inline-flex items-center gap-1 text-sm text-gray-500 hover:text-primary-500"><HiOutlineArrowLeft className="h-4 w-4" />{lang === 'es' ? 'Eventos' : 'Events'}</Link><div className="mt-5 rounded-2xl border border-red-200 bg-red-50 p-5 text-red-700">{error || (lang === 'es' ? 'Evento no encontrado.' : 'Event not found.')}</div></div>;
  }

  const { summary } = detail;
  const ordersWithPayment = detail.orders.filter(
    (order) => order.total > 0 && order.salesChannel !== 'complimentary' && order.salesChannel !== 'free_registration',
  );
  const paidTickets = ordersWithPayment.reduce((count, order) => count + order.expectedTickets, 0);
  const onlineSales = { tickets: 0, subtotal: 0, total: 0 };
  const doorSales = { tickets: 0, subtotal: 0, total: 0 };
  const unknownSales = { tickets: 0, subtotal: 0, total: 0 };
  for (const order of ordersWithPayment) {
    let sales = unknownSales;
    switch (order.salesChannel) {
      case 'online':
      case 'web':
        sales = onlineSales;
        break;
      case 'door_sale':
      case 'door_sale_tap_to_pay':
        sales = doorSales;
        break;
    }
    sales.tickets += order.expectedTickets;
    sales.subtotal += order.subtotal;
    sales.total += order.total;
  }
  const paidBuyers = new Set(ordersWithPayment.flatMap((order) => order.buyer ? [order.buyer.id] : [])).size;
  const courtesyTickets = detail.orders.reduce(
    (count, order) => count + (order.salesChannel === 'complimentary' ? order.expectedTickets : 0),
    0,
  );
  const otherUnpaidTickets = summary.expectedTickets - paidTickets - courtesyTickets;
  const channelLabels: Record<string, string> = {
    online: lang === 'es' ? 'En línea' : 'Online',
    web: lang === 'es' ? 'En línea' : 'Online',
    door_sale: lang === 'es' ? 'En puerta' : 'At the door',
    door_sale_tap_to_pay: lang === 'es' ? 'En puerta · Tap to Pay' : 'At the door · Tap to Pay',
    complimentary: lang === 'es' ? 'Cortesía' : 'Complimentary',
    free_registration: lang === 'es' ? 'Registro gratuito' : 'Free registration',
  };
  const disputedOrders = detail.orders.filter((order) => (order.stripeDisputes || []).length > 0);
  const disputeStatus = (status: string) => ({
    needs_response: lang === 'es' ? 'Por responder' : 'Needs response',
    under_review: lang === 'es' ? 'En revisión' : 'Under review',
    lost: lang === 'es' ? 'Perdida' : 'Lost',
    won: lang === 'es' ? 'Ganada' : 'Won',
    warning_needs_response: lang === 'es' ? 'Consulta por responder' : 'Inquiry needs response',
    warning_under_review: lang === 'es' ? 'Consulta en revisión' : 'Inquiry under review',
    warning_closed: lang === 'es' ? 'Consulta cerrada' : 'Inquiry closed',
  }[status] || (lang === 'es' ? 'En verificación' : 'Being verified'));
  const lpticketFees = Math.max(0, summary.grossCharged - summary.ticketRevenue);
  const estimatedStripeFees = summary.grossCharged > 0
    ? +(summary.grossCharged * 0.029 + ordersWithPayment.length * 0.30).toFixed(2)
    : 0;
  const lpticketProfit = +(lpticketFees - estimatedStripeFees).toFixed(2);
  const financialCards = [
    { label: lang === 'es' ? 'Total cobrado' : 'Total charged', value: money(summary.grossCharged), note: lang === 'es' ? 'Precio de las entradas más cargos' : 'Ticket prices plus fees', icon: HiOutlineCurrencyDollar, tone: 'cyan' },
    { label: lang === 'es' ? 'Ingresos por entradas' : 'Ticket revenue', value: money(summary.ticketRevenue), note: lang === 'es' ? 'Precio de las entradas, sin cargos' : 'Ticket prices, excluding fees', icon: HiOutlineCurrencyDollar, tone: 'sky' },
    { label: lang === 'es' ? 'Cargos cobrados' : 'Fees charged', value: money(lpticketFees), note: lang === 'es' ? 'Servicio y procesamiento' : 'Service and processing fees', icon: HiOutlineCurrencyDollar, tone: 'orange' },
    { label: lang === 'es' ? 'Comisión Stripe' : 'Stripe fees', value: `-${money(estimatedStripeFees)}`, note: lang === 'es' ? 'Estimación estándar por pago' : 'Standard estimate per payment', icon: HiOutlineCurrencyDollar, tone: 'purple' },
    { label: lang === 'es' ? 'Ganancia estimada de LPTicket' : 'Estimated LPTicket profit', value: money(lpticketProfit), note: lang === 'es' ? 'Cargos cobrados menos comisión estimada de Stripe' : 'Fees charged minus estimated Stripe fees', icon: HiOutlineCurrencyDollar, tone: 'green' },
    { label: lang === 'es' ? 'Órdenes pagadas' : 'Paid orders', value: String(ordersWithPayment.length), note: `${paidBuyers} ${lang === 'es' ? 'compradores únicos' : 'unique buyers'}`, icon: HiOutlineClipboardList, tone: 'amber' },
  ];
  const ticketCards = [
    { label: lang === 'es' ? 'Entradas pagadas' : 'Paid tickets', value: String(paidTickets), note: lang === 'es' ? 'Compras con cobro en línea o en puerta' : 'Payments collected online or at the door', icon: HiOutlineTicket, tone: 'blue' },
    { label: lang === 'es' ? 'Cortesías' : 'Complimentary tickets', value: String(courtesyTickets), note: lang === 'es' ? 'Invitaciones sin cobro' : 'Invitations issued free of charge', icon: HiOutlineTicket, tone: 'purple' },
    { label: lang === 'es' ? 'Asientos bloqueados' : 'Blocked seats', value: String(summary.lockedSeats), note: lang === 'es' ? 'Fuera de la venta' : 'Unavailable for sale', icon: HiOutlineUsers, tone: 'rose' },
    { label: lang === 'es' ? 'Entradas emitidas' : 'Issued tickets', value: String(summary.issuedTickets), note: `${summary.scannedTickets} ${lang === 'es' ? 'escaneadas ·' : 'scanned ·'} ${summary.pendingTickets} ${lang === 'es' ? 'por escanear' : 'to scan'}`, icon: HiOutlineCheckCircle, tone: 'teal' },
  ];
  if (otherUnpaidTickets > 0) {
    ticketCards.splice(2, 0, { label: lang === 'es' ? 'Otras entradas sin cobro' : 'Other no-charge tickets', value: String(otherUnpaidTickets), note: lang === 'es' ? 'Registros gratuitos y otras órdenes sin pago' : 'Free registrations and other no-charge orders', icon: HiOutlineTicket, tone: 'sky' });
  }
  const salesByChannel = [
    { label: lang === 'es' ? 'Entradas vendidas en línea' : 'Tickets sold online', sales: onlineSales, tone: 'sky' },
    { label: lang === 'es' ? 'Entradas vendidas en puerta' : 'Tickets sold at the door', sales: doorSales, tone: 'teal' },
  ];
  if (unknownSales.total > 0) {
    salesByChannel.push({ label: lang === 'es' ? 'Entradas con canal sin identificar' : 'Tickets with an unidentified channel', sales: unknownSales, tone: 'amber' });
  }
  const channelCards = salesByChannel.map(({ label, sales, tone }) => ({
    label,
    value: String(sales.tickets),
    note: lang === 'es'
      ? `${money(sales.subtotal)} sin cargos · ${money(sales.total)} cobrados`
      : `${money(sales.subtotal)} before fees · ${money(sales.total)} charged`,
    icon: HiOutlineTicket,
    tone,
  }));
  const cardGroups = [
    { cards: financialCards, columns: 'xl:grid-cols-3' },
    { cards: channelCards, columns: unknownSales.total > 0 ? 'xl:grid-cols-3' : '' },
    { cards: ticketCards, columns: otherUnpaidTickets > 0 ? 'xl:grid-cols-5' : 'xl:grid-cols-4' },
  ];
  const cardTones: Record<string, { surface: string; marker: string; label: string; value: string; note: string; icon: string }> = {
    cyan: { surface: 'border-cyan-400/30 bg-cyan-500/10', marker: 'financial-tone-cyan', label: 'text-cyan-300', value: 'text-cyan-300', note: 'text-cyan-100/65', icon: 'bg-cyan-500/20 text-cyan-300' },
    sky: { surface: 'border-sky-400/30 bg-sky-500/10', marker: 'financial-tone-sky', label: 'text-sky-300', value: 'text-sky-300', note: 'text-sky-100/65', icon: 'bg-sky-500/20 text-sky-300' },
    orange: { surface: 'border-orange-400/35 bg-orange-500/10', marker: 'financial-tone-orange', label: 'text-orange-300', value: 'text-orange-300', note: 'text-orange-100/65', icon: 'bg-orange-500/20 text-orange-300' },
    purple: { surface: 'border-purple-400/35 bg-purple-500/15', marker: 'financial-tone-purple', label: 'text-purple-300', value: 'text-purple-300', note: 'text-purple-100/65', icon: 'bg-purple-500/20 text-purple-300' },
    green: { surface: 'border-emerald-400/35 bg-emerald-500/15', marker: 'financial-tone-emerald', label: 'text-emerald-300', value: 'text-emerald-300', note: 'text-emerald-100/65', icon: 'bg-emerald-500/20 text-emerald-300' },
    amber: { surface: 'border-amber-400/35 bg-amber-500/15', marker: 'financial-tone-amber', label: 'text-amber-300', value: 'text-amber-300', note: 'text-amber-100/65', icon: 'bg-amber-500/20 text-amber-300' },
    blue: { surface: 'border-blue-400/30 bg-blue-500/10', marker: 'financial-tone-blue', label: 'text-blue-300', value: 'text-blue-300', note: 'text-blue-100/65', icon: 'bg-blue-500/20 text-blue-300' },
    teal: { surface: 'border-teal-400/30 bg-teal-500/10', marker: 'financial-tone-teal', label: 'text-teal-300', value: 'text-teal-300', note: 'text-teal-100/65', icon: 'bg-teal-500/20 text-teal-300' },
    rose: { surface: 'border-rose-400/30 bg-rose-500/10', marker: 'financial-tone-rose', label: 'text-rose-300', value: 'text-rose-300', note: 'text-rose-100/65', icon: 'bg-rose-500/20 text-rose-300' },
  };

  return (
    <div className="premium-shell space-y-6 p-6 lg:p-8">
      <div>
        <Link href="/admin/events" className="inline-flex items-center gap-1 text-sm font-semibold text-gray-500 transition-colors hover:text-primary-500"><HiOutlineArrowLeft className="h-4 w-4" />{lang === 'es' ? 'Volver a eventos' : 'Back to events'}</Link>
        <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <p className="text-xs font-black uppercase tracking-[0.2em] text-[#F97316]">{lang === 'es' ? 'Solo administración' : 'Admin only'}</p>
            <h1 className="mt-1 text-3xl font-black text-white">{detail.event.title}</h1>
            <p className="mt-2 text-sm font-medium text-gray-500">{[date, detail.event.venueName, organizer].filter(Boolean).join(' · ')}</p>
          </div>
          <span className="inline-flex w-fit rounded-full border border-[#F97316]/25 bg-orange-50 px-3 py-1.5 text-xs font-black text-[#C65A09]">{lang === 'es' ? 'Auditoría financiera' : 'Financial audit'}</span>
        </div>
      </div>

      {discrepancy && <div className="flex gap-3 rounded-2xl border border-[#EA580C] bg-[#F97316] p-4 !text-white shadow-sm shadow-orange-950/20"><HiOutlineExclamationCircle className="mt-0.5 h-5 w-5 shrink-0 !text-white" /><div><p className="font-black !text-white">{lang === 'es' ? 'Diferencia entre órdenes y entradas emitidas' : 'Difference between orders and issued tickets'}</p><p className="mt-1 text-sm font-medium !text-white">{summary.extraIssuedTickets > 0 ? `${summary.extraIssuedTickets} ${lang === 'es' ? 'entrada(s) adicional(es) emitida(s).' : 'extra ticket(s) issued.'}` : `${summary.missingTickets} ${lang === 'es' ? 'entrada(s) pendiente(s) de emitir.' : 'ticket(s) still missing.'}`} {lang === 'es' ? 'Los ingresos se calculan desde las órdenes pagadas, no desde estas entradas.' : 'Revenue is calculated from paid orders, not from these tickets.'}</p></div></div>}

      <section className="rounded-2xl border border-amber-400/30 bg-slate-900 p-5 text-slate-200">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-black text-white">{lang === 'es' ? 'Disputas de pago' : 'Payment disputes'}</h2>
          <button onClick={syncDisputes} disabled={disputesSyncing || payoutSaving} className="rounded-xl border border-amber-400/40 bg-amber-500/10 px-4 py-2 text-sm font-bold text-amber-100 disabled:opacity-50">
            {disputesSyncing ? (lang === 'es' ? 'Sincronizando...' : 'Synchronizing...') : (lang === 'es' ? 'Sincronizar con Stripe' : 'Synchronize with Stripe')}
          </button>
        </div>
        <p className="mt-2 text-sm text-slate-300">{lang === 'es' ? 'Las entradas de compras disputadas se excluyen del saldo del organizador mientras la disputa esté abierta o perdida. Si se gana, el importe vuelve al saldo.' : 'Disputed ticket amounts are excluded from organizer payouts while open or lost. Winning restores the amount to the balance.'}</p>
        <p className="mt-3 font-bold text-white">{lang === 'es' ? 'Entradas retenidas o descontadas: ' : 'Ticket amounts withheld or deducted: '}{money(summary.organizerDisputeAdjustments || 0)}</p>
        {summary.organizerRecoverable > 0 && <p className="mt-2 rounded-xl border border-red-400/30 bg-red-500/10 p-3 font-bold text-red-200">{lang === 'es' ? 'Pagos ya registrados por compensar: ' : 'Recorded payouts to offset: '}{money(summary.organizerRecoverable)}</p>}
        {disputesMessage && <p role="status" className="mt-3 text-sm text-emerald-200">{disputesMessage}</p>}
        {disputesError && <p role="alert" className="mt-3 text-sm text-red-200">{disputesError}</p>}
        <div className="mt-4 max-h-96 space-y-3 overflow-auto">
          {disputedOrders.length === 0 ? <p className="text-sm text-slate-400">{lang === 'es' ? 'No hay disputas registradas. Sincroniza para comprobar también las anteriores.' : 'No disputes recorded. Synchronize to check historical disputes as well.'}</p> : disputedOrders.map((order) => (
            <article key={order.id} className="rounded-xl border border-slate-700 bg-slate-950 p-4">
              <h3 className="font-bold text-white">{[order.buyer?.firstName, order.buyer?.lastName].filter(Boolean).join(' ') || order.buyer?.email || order.id}</h3>
              <p className="mt-1 text-sm text-slate-300">{lang === 'es' ? 'Excluido del saldo del organizador: ' : 'Excluded from organizer payout: '}{money(order.organizerDisputeAdjustment || 0)}</p>
              {(order.stripeDisputes || []).map((dispute) => <div key={dispute.id} className="mt-3 border-t border-slate-700 pt-2 text-sm">
                <p className="font-bold text-amber-100">{disputeStatus(dispute.status)} · {money(dispute.amount)}</p>
                <p className="break-all text-xs text-slate-400">{dispute.id}</p>
                {dispute.evidenceDueBy && ['needs_response', 'warning_needs_response'].includes(dispute.status) && <p className="mt-1 text-slate-300">{lang === 'es' ? 'Responder antes de: ' : 'Respond by: '}{new Intl.DateTimeFormat(lang === 'es' ? 'es-US' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(dispute.evidenceDueBy))}</p>}
              </div>)}
            </article>
          ))}
        </div>
      </section>

      <section className="overflow-hidden rounded-2xl border border-[rgba(10,55,90,0.10)] bg-white shadow-sm">
        <div className="border-b border-gray-100 bg-gradient-to-r from-[#0A375A] to-[#123f65] px-5 py-4 text-white">
          <h2 className="text-xs font-black uppercase tracking-[0.18em] text-orange-300">{lang === 'es' ? 'Resumen del evento' : 'Event summary'}</h2>
          <p className="mt-1 text-sm font-medium text-white/75">{lang === 'es' ? 'Las entradas emitidas incluyen las compras y las entradas sin cobro.' : 'Issued tickets include purchases and no-charge tickets.'}</p>
        </div>
        <div className="space-y-3 p-4">
          {cardGroups.map(({ cards, columns }) => (
            <div key={cards[0].label} className={`grid grid-cols-1 gap-3 sm:grid-cols-2 ${columns}`}>
              {cards.map((card) => {
                const tone = cardTones[card.tone];
                return (
                  <div key={card.label} className={`flex items-start justify-between gap-3 rounded-2xl border p-4 ${tone.surface} ${tone.marker}`}>
                    <div>
                      <p className={`financial-card-label text-xs font-bold uppercase tracking-wide ${tone.label}`}>{card.label}</p>
                      <p className={`financial-card-value mt-2 text-2xl font-black ${tone.value}`}>{card.value}</p>
                      <p className={`financial-card-note mt-1 text-xs font-semibold ${tone.note}`}>{card.note}</p>
                    </div>
                    <div className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${tone.icon}`}><card.icon className="h-5 w-5" /></div>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      </section>

      <section className="overflow-hidden rounded-2xl border border-[rgba(10,55,90,0.10)] bg-white shadow-sm">
        <div className="flex flex-col gap-4 border-b border-gray-100 bg-gradient-to-r from-[#0A375A] to-[#123f65] px-5 py-4 text-white sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p className="text-xs font-black uppercase tracking-[0.18em] text-orange-300">{lang === 'es' ? 'Pagos al organizador' : 'Organizer payouts'}</p>
            <p className="mt-1 text-sm font-medium text-white/75">{lang === 'es' ? 'Registro interno de transferencias ya realizadas. No procesa ni mueve dinero.' : 'Internal record of completed transfers. It does not process or move money.'}</p>
          </div>
          <button onClick={openPayoutModal} disabled={disputesSyncing || summary.organizerPending <= 0 || summary.pendingFeeReconciliations > 0} className="rounded-xl bg-[#F97316] px-4 py-2.5 text-sm font-black text-white shadow-sm transition hover:bg-[#EA580C] disabled:cursor-not-allowed disabled:opacity-50">
            {summary.pendingFeeReconciliations > 0
              ? (lang === 'es' ? 'Esperando costo de Stripe' : 'Waiting for Stripe fee')
              : summary.organizerPending > 0
                ? (lang === 'es' ? 'Registrar pago' : 'Record payout')
                : summary.organizerRecoverable > 0
                  ? (lang === 'es' ? 'Saldo por compensar' : 'Balance to offset')
                  : (lang === 'es' ? 'Saldo pagado' : 'Balance paid')}
          </button>
        </div>
        <div className="grid grid-cols-1 gap-3 p-4 md:grid-cols-2 xl:grid-cols-4">
          <div className="financial-tone-sky rounded-2xl border border-sky-400/30 bg-sky-500/10 p-4"><p className="financial-card-label text-xs font-bold uppercase tracking-wide text-sky-300">{lang === 'es' ? 'Monto para organizador' : 'Organizer ticket revenue'}</p><p className="financial-card-value mt-2 text-2xl font-black text-sky-300">{money(summary.ticketRevenue)}</p><p className="financial-card-note mt-1 text-xs font-semibold text-sky-100/65">{lang === 'es' ? 'Ingresos por entradas, sin fees' : 'Ticket revenue, excluding fees'}</p></div>
          <div className="financial-tone-orange rounded-2xl border border-orange-400/35 bg-orange-500/15 p-4"><p className="financial-card-label text-xs font-bold uppercase tracking-wide text-orange-300">{lang === 'es' ? 'Ajuste adicional de Klarna' : 'Additional Klarna adjustment'}</p><p className="financial-card-value mt-2 text-2xl font-black text-orange-300">-{money(summary.organizerProcessingAdjustments)}</p><p className="financial-card-note mt-1 text-xs font-semibold text-orange-100/65">{summary.pendingFeeReconciliations > 0 ? `${summary.pendingFeeReconciliations} ${lang === 'es' ? 'orden(es) esperando el costo real de Stripe' : 'order(s) waiting for the actual Stripe fee'}` : (lang === 'es' ? 'Diferencia sobre la tarifa estándar de tarjeta' : 'Difference above the standard card fee')}</p></div>
          <div className="financial-tone-emerald rounded-2xl border border-emerald-400/35 bg-emerald-500/15 p-4"><p className="financial-card-label text-xs font-bold uppercase tracking-wide text-emerald-300">{lang === 'es' ? 'Pagado al organizador' : 'Paid to organizer'}</p><p className="financial-card-value mt-2 text-2xl font-black text-emerald-300">{money(summary.organizerPaid)}</p><p className="financial-card-note mt-1 text-xs font-semibold text-emerald-100/65">{detail.organizerPayouts.length} {lang === 'es' ? 'pago(s) registrado(s)' : 'recorded payout(s)'}</p></div>
          <div className="financial-tone-red rounded-2xl border border-red-400/35 bg-red-500/15 p-4"><p className="financial-card-label text-xs font-bold uppercase tracking-wide text-red-300">{lang === 'es' ? 'Pendiente por pagar' : 'Pending payout'}</p><p className="financial-card-value mt-2 text-2xl font-black text-red-300">{money(summary.organizerPending)}</p><p className="financial-card-note mt-1 text-xs font-semibold text-red-100/65">{lang === 'es' ? 'Saldo registrado; se verifica con Stripe antes de registrar el pago' : 'Recorded balance; verified with Stripe before recording a payout'}</p></div>
        </div>
        {summary.pendingFeeReconciliations > 0 && <div className="mx-4 mb-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-800">{lang === 'es' ? 'El pago al organizador queda protegido hasta que Stripe confirme el costo real de las órdenes Klarna pendientes. Las ventas y las entradas no se detienen.' : 'Organizer payout is protected until Stripe confirms the actual cost of pending Klarna orders. Sales and ticket issuance continue.'}</div>}
        <div className="border-t border-gray-100 px-5 py-4">
          <h2 className="font-black text-[#0A375A]">{lang === 'es' ? 'Historial de pagos' : 'Payout history'}</h2>
          {detail.organizerPayouts.length === 0 ? <p className="mt-2 text-sm text-gray-500">{lang === 'es' ? 'Aún no has registrado pagos para este organizador.' : 'No payouts have been recorded for this organizer yet.'}</p> : <div className="mt-3 max-h-60 overflow-auto rounded-xl border border-gray-100"><table className="min-w-full text-left text-sm"><thead className="sticky top-0 bg-gray-50 text-xs font-black uppercase tracking-wide text-gray-500"><tr><th className="px-4 py-3">{lang === 'es' ? 'Fecha' : 'Date'}</th><th className="px-4 py-3 text-right">{lang === 'es' ? 'Monto' : 'Amount'}</th><th className="px-4 py-3">{lang === 'es' ? 'Referencia' : 'Reference'}</th><th className="px-4 py-3">{lang === 'es' ? 'Registrado por' : 'Recorded by'}</th></tr></thead><tbody>{detail.organizerPayouts.map((payout) => { const recorder = payout.recordedBy ? `${payout.recordedBy.firstName || ''} ${payout.recordedBy.lastName || ''}`.trim() || payout.recordedBy.email : '—'; return <tr key={payout.id} className="border-t border-gray-100"><td className="px-4 py-3 text-gray-600">{new Intl.DateTimeFormat(lang === 'es' ? 'es-US' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(payout.paidAt))}</td><td className="px-4 py-3 text-right font-black text-emerald-700">{money(payout.amount)}</td><td className="px-4 py-3 text-gray-600">{payout.note || '—'}</td><td className="px-4 py-3 text-gray-600">{recorder}</td></tr>; })}</tbody></table></div>}
        </div>
      </section>

      <section className="overflow-hidden rounded-2xl border border-gray-200 bg-white shadow-sm"><div className="border-b border-gray-100 px-5 py-4"><h2 className="font-black text-[#0A375A]">{lang === 'es' ? 'Entradas por sección' : 'Tickets by section'}</h2><p className="mt-1 text-sm text-gray-500">{lang === 'es' ? 'Conteo físico de los códigos emitidos. Se muestran hasta 10 filas; usa el scroll para ver las demás.' : 'Physical count of issued ticket codes. Up to 10 rows are visible; scroll for the rest.'}</p></div><div className="max-h-[548px] overflow-auto"><table className="min-w-full text-left text-sm"><thead className="sticky top-0 z-10 bg-gray-50 text-xs font-black uppercase tracking-wide text-gray-500 shadow-[0_1px_0_0_rgba(229,231,235,1)]"><tr><th className="px-5 py-3">{lang === 'es' ? 'Sección' : 'Section'}</th><th className="px-5 py-3 text-right">{lang === 'es' ? 'Emitidas' : 'Issued'}</th><th className="px-5 py-3 text-right">{lang === 'es' ? 'Escaneadas' : 'Scanned'}</th><th className="px-5 py-3 text-right">{lang === 'es' ? 'Pendientes' : 'Pending'}</th></tr></thead><tbody>{detail.sections.length ? detail.sections.map((section) => <tr key={section.name} className="border-t border-gray-100"><td className="px-5 py-3 font-bold text-gray-800">{section.name}</td><td className="px-5 py-3 text-right font-semibold">{section.issued}</td><td className="px-5 py-3 text-right font-semibold text-emerald-700">{section.scanned}</td><td className="px-5 py-3 text-right font-semibold text-amber-700">{section.pending}</td></tr>) : <tr><td className="px-5 py-5 text-gray-500" colSpan={4}>{lang === 'es' ? 'Aún no hay entradas emitidas.' : 'No tickets have been issued yet.'}</td></tr>}</tbody></table></div></section>

      <section className="overflow-hidden rounded-2xl border border-gray-200 bg-white shadow-sm">
        <div className="border-b border-gray-100 px-5 py-4">
          <h2 className="font-black text-[#0A375A]">{lang === 'es' ? 'Órdenes confirmadas y emisión' : 'Confirmed orders and issuance'}</h2>
          <p className="mt-1 text-sm text-gray-500">{lang === 'es' ? 'Consulta la cantidad confirmada, los códigos emitidos y el cobro de cada compra, cortesía o registro gratuito.' : 'Review confirmed quantities, issued codes and charges for each purchase, complimentary order or free registration.'}</p>
        </div>
        <div className="max-h-[708px] overflow-auto">
          <table className="min-w-[1080px] w-full text-left text-sm">
            <thead className="sticky top-0 z-10 bg-gray-50 text-xs font-black uppercase tracking-wide text-gray-500 shadow-[0_1px_0_0_rgba(229,231,235,0.1)]">
              <tr>
                <th className="px-5 py-3">{lang === 'es' ? 'Persona' : 'Customer'}</th>
                <th className="px-5 py-3">{lang === 'es' ? 'Fecha' : 'Date'}</th>
                <th className="px-5 py-3 text-right">{lang === 'es' ? 'Confirmadas' : 'Confirmed'}</th>
                <th className="px-5 py-3 text-right">{lang === 'es' ? 'Emitidas' : 'Issued'}</th>
                <th className="px-5 py-3">{lang === 'es' ? 'Precio por entrada' : 'Ticket price'}</th>
                <th className="px-5 py-3 text-right">{lang === 'es' ? 'Cargos' : 'Fees'}</th>
                <th className="px-5 py-3 text-right">{lang === 'es' ? 'Ajuste Klarna' : 'Klarna adjustment'}</th>
                <th className="px-5 py-3 text-right">{lang === 'es' ? 'Total cobrado' : 'Total charged'}</th>
                <th className="px-5 py-3">{lang === 'es' ? 'Canal' : 'Channel'}</th>
              </tr>
            </thead>
            <tbody>
              {detail.orders.map((order) => {
                const buyer = order.buyer ? `${order.buyer.firstName || ''} ${order.buyer.lastName || ''}`.trim() || order.buyer.email : '—';
                const prices = Object.entries(order.ticketPrices).map(([price, count]) => `${money(Number(price))} × ${count}`).join(', ') || '—';
                const channel = order.salesChannel ? channelLabels[order.salesChannel] ?? order.salesChannel : '—';
                return (
                  <tr key={order.id} className="border-t border-gray-100">
                    <td className="px-5 py-3">
                      <p className="font-bold text-gray-800">{buyer}</p>
                      <p className="text-xs text-gray-500">{order.buyer?.email || ''}</p>
                    </td>
                    <td className="px-5 py-3 text-gray-600">{new Intl.DateTimeFormat(lang === 'es' ? 'es-US' : 'en-US', { dateStyle: 'short', timeStyle: 'short', timeZone: detail.event.eventTimezone || undefined }).format(new Date(order.paidAt))}</td>
                    <td className="px-5 py-3 text-right font-semibold">{order.expectedTickets}</td>
                    <td className={`px-5 py-3 text-right font-black ${order.extraIssuedTickets ? 'text-amber-700' : 'text-gray-800'}`}>{order.issuedTickets}{order.extraIssuedTickets ? ` (+${order.extraIssuedTickets})` : ''}</td>
                    <td className="px-5 py-3 text-gray-700">{prices}</td>
                    <td className="px-5 py-3 text-right text-gray-700">{money(order.lpFee + order.processingFee)}</td>
                    <td className="px-5 py-3 text-right">
                      <p className="font-bold text-[#C65A09]">{order.organizerProcessingAdjustment > 0 ? `-${money(order.organizerProcessingAdjustment)}` : money(0)}</p>
                      {order.stripeFeeReconciliationStatus === 'pending' && <p className="text-[11px] font-semibold text-amber-700">{lang === 'es' ? 'Esperando Stripe' : 'Waiting for Stripe'}</p>}
                    </td>
                    <td className="px-5 py-3 text-right font-black text-[#0A375A]">{money(order.total)}</td>
                    <td className="px-5 py-3 text-gray-600">
                      <p>{channel}</p>
                      {order.paymentMethodType && order.paymentMethodType !== 'free' && <p className="text-xs font-bold uppercase text-[#0A375A]">{order.paymentMethodType}</p>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {showPayoutModal && <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
        <div className="absolute inset-0 bg-slate-950/70 backdrop-blur-sm" onClick={() => !payoutSaving && !payoutVerifying && setShowPayoutModal(false)} />
        <div role="dialog" aria-modal="true" aria-labelledby="payout-title" className="relative max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl border border-slate-700 bg-slate-900 text-slate-200 shadow-2xl">
          <div className="flex items-start justify-between gap-4 border-b border-slate-700 px-5 py-4">
            <div><p className="text-xs font-black uppercase tracking-[0.18em] text-orange-300">{lang === 'es' ? 'Pago externo' : 'External payout'}</p><h2 id="payout-title" className="mt-1 text-xl font-black text-white">{lang === 'es' ? 'Registrar pago al organizador' : 'Record organizer payout'}</h2><p className="mt-1 text-sm text-slate-300">{organizer}</p></div>
            <button aria-label={lang === 'es' ? 'Cerrar' : 'Close'} onClick={() => setShowPayoutModal(false)} disabled={payoutSaving || payoutVerifying} className="rounded-lg p-2 text-white disabled:opacity-40"><HiOutlineX className="h-5 w-5" /></button>
          </div>
          <div className="space-y-4 p-5">
            {payoutVerifying && <p role="status" className="rounded-xl border border-amber-400/30 bg-slate-950 p-4 text-amber-100">{lang === 'es' ? 'Verificando los cobros con Stripe. Espera antes de pagar al organizador.' : 'Checking payments with Stripe. Wait before paying the organizer.'}</p>}
            {payoutVerification && <div className="rounded-xl border border-emerald-400/30 bg-slate-950 p-4">
              <p className="text-xs font-bold uppercase tracking-wide text-white">{lang === 'es' ? 'Disponible verificado con Stripe' : 'Available balance verified with Stripe'}</p>
              <p className="mt-1 text-2xl font-black text-emerald-200">{money(payoutVerification.organizerPending)}</p>
              <p className="mt-2 text-sm text-slate-300">{lang === 'es' ? 'Entradas excluidas por cobros fallidos, cancelaciones, reembolsos o disputas: ' : 'Ticket amounts excluded for failed payments, cancellations, refunds or disputes: '}{money(payoutVerification.excludedTicketAmount)}</p>
              {payoutVerification.organizerRecoverable > 0 && <p className="mt-2 text-sm text-red-200">{lang === 'es' ? 'Pagos por compensar: ' : 'Payouts to offset: '}{money(payoutVerification.organizerRecoverable)}</p>}
            </div>}
            <p className="text-sm text-slate-300">{lang === 'es' ? 'No envía dinero. Registra una transferencia externa y vuelve a comprobar Stripe al confirmar.' : 'Does not send money. Records an external transfer and checks Stripe again on confirmation.'}</p>
            <label className="block text-sm font-bold text-white"><span>{lang === 'es' ? 'Monto pagado' : 'Amount paid'} ({currency})</span>
              <input type="number" min="0.01" max={payoutVerification?.organizerPending || 0} step="0.01" value={payoutAmount} disabled={!payoutVerification || payoutSaving || payoutVerifying} onChange={(event) => setPayoutAmount(event.target.value)} className="mt-2 w-full rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 font-bold text-white outline-none focus:border-orange-400 disabled:opacity-40" />
            </label>
            <label className="block text-sm font-bold text-white"><span>{lang === 'es' ? 'Referencia o nota (opcional)' : 'Reference or note (optional)'}</span>
              <input value={payoutNote} maxLength={300} disabled={payoutSaving || payoutVerifying} onChange={(event) => setPayoutNote(event.target.value)} placeholder={lang === 'es' ? 'Zelle, transferencia bancaria, efectivo...' : 'Zelle, bank transfer, cash...'} className="mt-2 w-full rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-sm text-white outline-none [&&::placeholder]:!text-slate-300 focus:border-orange-400" />
            </label>
            {payoutError && <p role="alert" className="rounded-xl border border-red-400/30 bg-red-500/10 px-3 py-2 text-sm font-semibold text-red-200">{payoutError}</p>}
            {!payoutVerification && !payoutVerifying && <button onClick={openPayoutModal} disabled={payoutSaving} className="w-full rounded-xl border border-amber-400/40 bg-slate-950 px-4 py-3 text-sm font-bold text-amber-100">{lang === 'es' ? 'Volver a verificar con Stripe' : 'Verify with Stripe again'}</button>}
            <div className="flex gap-3 pt-1">
              <button onClick={() => setShowPayoutModal(false)} disabled={payoutSaving || payoutVerifying} className="flex-1 rounded-xl border border-slate-700 px-4 py-3 text-sm font-black text-white disabled:opacity-40">{lang === 'es' ? 'Cancelar' : 'Cancel'}</button>
              <button onClick={recordPayout} disabled={payoutSaving || payoutVerifying || !payoutVerification || payoutVerification.organizerPending <= 0} className="flex-1 rounded-xl bg-[#F97316] px-4 py-3 text-sm font-black text-white disabled:opacity-40">{payoutSaving ? (lang === 'es' ? 'Verificando y guardando...' : 'Checking and saving...') : (lang === 'es' ? 'Confirmar pago' : 'Confirm payout')}</button>
            </div>
          </div>
        </div>
      </div>}

    </div>
  );
}
