import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import admin from 'firebase-admin';
import rateLimit from 'express-rate-limit';
import crypto from 'crypto';
import { createServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { createDriverAvailability, observeAvailabilityJob } from './driver-availability.js';
import { attachDriverAvailability } from './driver-availability-socket.js';
import { createOfferAlerts } from './offer-alert.js';
import { createCallPushDispatcher, callOfferExpiry, reconcileCallOffers } from './driver-call-alerts.js';
import { createDriverTelegram } from './driver-telegram.js';
import { publicDriverCard, publicDriverId, sortPublicDrivers, referralCode, normalizeReferralCode, monthKey } from './customer-menu.js';
import { reachedPickup, lateCancelState, lateCancelBlocker, waitCancelState, waitCancelBlocker } from './ride-late.js';
import { createCallStore, CALL_RING_MS } from './ride-call.js';
import { iosAlert, driverPlatform } from './ios-push.js';
import { mpPaymentForm } from './payment-form.js';
import { createLiveJobs } from './live-jobs.js';
import { createDbUsage, instrumentFirestore, quotaDayKey, FREE_READS_PER_DAY, FREE_WRITES_PER_DAY } from './db-usage.js';
import { parseRating, ratingBlocker, ratingSummary, driverRatingView, RATING_TAGS } from './ride-rating.js';
import { validateLocation } from './tracking-policy.js';
import { isUnsentLegacyImport, integrationDeliveryId } from './integration-state.js';
import { createSupportAutomation, enrichSupportMessage, SUPPORT_PHONE, chooseDriverGroup, brazilPhone } from './support-automation.js';
import { addressSearchVariants, addressFeatureMatches, streetNumber } from './address-search.js';
import { createGeocodeSearch } from './geocode-search.js';
import { osrmRouteSteps } from './route-steps.js';
import { provaPorGps, mensagemSemProva, codigoChegada, CODIGO_CHEGADA_TENTATIVAS } from './ride-finish.js';
import { cidadeDeForaDoEndereco } from './pickup-outside.js';

const searchMapAddress = createGeocodeSearch();
import { prepareQuickDelivery, quickDeliveryFare, planFare } from './quick-delivery.js';
import { deliveryReportQuantity, buildCompanyDeliveryReport } from './delivery-report.js';
import { companyProfileUpdate } from './company-profile.js';
import { protectedDelivery, deliveryHeld, completionReason, assertCompanyDelivery } from './delivery-completion.js';
import { safeDepositCheckout, assertDepositPayment, assertDepositCompany, depositPaymentAmounts, companyDepositView } from './company-deposit.js';
import { createLearnedAddresses, newlyDelivered, sanitizeStops, stopsSummary } from './delivery-stops.js';
import { GAZETTEER_CITIES, gazetteerCityKey, gazetteerFor } from './conchal-gazetteer.js';
import { SERVED_CITIES, SERVED_CITIES_TEXT, noServedCities, onlyServedCity } from './served-cities.js';
import { REPASSE_POR_ENTREGA, entregaEmpresaNoRepasse, entregasDaChamada, repasseSemanal, semanaDe, semanaValida } from './representantes.js';
import { createWhatsappBooking, BOOKING_CITIES } from './whatsapp-booking.js';
import { createCustomerCards, repasseUpdate } from './customer-cards.js';
import { createDriverSessions, driverSessionValid, legacyProofAllowed } from './driver-sessions.js';
import { DRIVER_TERMS_VERSION, driverTermsError, driverTermsMissing, driverTermsRecord, driverTermsStatus } from './driver-terms.js';
import { createGeminiReceiptReader, createGeminiSupport, reserveGeminiQuota, reserveSupportAiQuota, GEMINI_DEFAULT_MODEL, GEMINI_MODELS } from './gemini-support.js';
import { createOpenRouterSupport, createSupportAiChain, OPENROUTER_FREE_MODEL } from './openrouter-support.js';
import { buscarResumoFood } from './food-summary.js';
import { ehPedidoFood, posicaoParaFood, ACOES_FOOD, FOOD_OFFER_MS, idOfertaFood, pedidoDaOferta, avaliacaoFood, avisoFood, chamarFood, chaveFoodConfere, foodConfigurado, motoboyParaFood, pushEntregaFood, textoGrupoFood, eventoGanhoFood, pushChatFood } from './food-bridge.js';

const PORT = Number(process.env.PORT || 10000);
const DRIVER_PERCENT = Number(process.env.DRIVER_PERCENT || 0.7);
const APP_PERCENT = Number(process.env.APP_PERCENT || 0.3);
const RIDE_EXPIRE_MINUTES = Number(process.env.RIDE_EXPIRE_MINUTES || process.env.PENDING_EXPIRE_MINUTES || 10);
const DELIVERY_EXPIRE_MINUTES = Number(process.env.DELIVERY_EXPIRE_MINUTES || 15);
const RIDE_EXPIRE_MS = RIDE_EXPIRE_MINUTES * 60 * 1000;
const DELIVERY_EXPIRE_MS = DELIVERY_EXPIRE_MINUTES * 60 * 1000;
const ACCEPTED_NOTICE_MS = Number(process.env.ACCEPTED_NOTICE_MINUTES || 6) * 60 * 1000;
const DUPLICATE_RIDE_MS = Number(process.env.DUPLICATE_RIDE_SECONDS || 45) * 1000;
const MP_API = 'https://api.mercadopago.com';
const BACKEND_BASE_URL = String(process.env.BACKEND_BASE_URL || 'https://motoboy-conchal.onrender.com').replace(/\/$/, '');
const OWNER_WHATSAPP = onlyDigits(process.env.OWNER_WHATSAPP || process.env.SUPPORT_PHONE || '5519992306488');
const OWNER_PIX_KEY = String(process.env.OWNER_PIX_KEY || '7b1c6034-c04d-4e91-9e83-e7f6a10b4b5a').trim();
const GEOAPIFY_API_KEY = process.env.GEOAPIFY_API_KEY || '1361a528dcbe484e8143a19929527781';
// Login do motoboy guardado por 20 min (antes 5): cai na hora se o servidor gravar o cadastro dele.
const DRIVER_PROOF_CACHE_MS = 20 * 60 * 1000;
const COMPANY_SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const SUPPORT_SESSION_MS = 12 * 60 * 60 * 1000;
const CUSTOMER_SESSION_MS = 90 * 24 * 60 * 60 * 1000;
const CUSTOMER_OTP_MS = 10 * 60 * 1000;
const CAR_CUSTOMER_OTP_MS = 15 * 60 * 1000;
const CUSTOMER_VERIFICATION_MS = 20 * 60 * 1000;
const CAR_CUSTOMER_SESSION_MS = 90 * 24 * 60 * 60 * 1000;
const CAR_RIDE_EXPIRE_MS = Number(process.env.CAR_RIDE_EXPIRE_MINUTES || 8) * 60 * 1000;
const CAR_DRIVER_PERCENT = Math.max(0.5, Math.min(0.95, Number(process.env.CAR_DRIVER_PERCENT || 0.8)));
const CUSTOMER_FREE_RIDES = Math.max(1, Number(process.env.CUSTOMER_FREE_RIDES || 3));
const CUSTOMER_REGISTRATION_ENFORCED = String(process.env.CUSTOMER_REGISTRATION_ENFORCED || '').toLowerCase() === 'true';
const CAR_FREE_RIDES = Math.max(1, Number(process.env.CAR_FREE_RIDES || 3));
const MP_OAUTH_STATE_MS = 10 * 60 * 1000;
const driverProofCache = new Map();
const carDriverCache = new Map();
const ADMIN_STATE_CACHE_MS = 2 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
let adminStateCache = null;
let supportOperationsCache = null;
let cleanupRunning = false;
const driverEarningsInitializations = new Map();
const automaticWhatsappMessages = new Map();

// ── Integration constants & minimum balance ──
const MIN_INTEGRATION_BALANCE = 6.50;

// ── Cardápio Web automatic polling (in-memory, zero Firebase cost) ──
const CARDAPIO_WEB_POLL_INTERVAL_MS = 45 * 1000;
// Lista de lojas com integracao: relida a cada 15 min (antes 5); ligar/desligar na tela ja atualiza na hora.
const CARDAPIO_WEB_COMPANIES_REFRESH_MS = 15 * 60 * 1000;
const cardapioWebActiveCompanies = new Map(); // companyId → { apiKey, storeCode, tipoEntrega, empresa, retirada, companyData }
const cardapioWebSeenOrders = new Map(); // companyId → Set<externalId>
const cardapioWebPendingOrders = new Map(); // companyId → Map<externalId, orderPreview>
let cardapioWebLastCompanyRefresh = 0;

// ── PediPlus automatic polling (in-memory, zero Firebase cost) ──
const PEDIPLUS_POLL_INTERVAL_MS = 45 * 1000;
// Lista de lojas com integracao: relida a cada 15 min (antes 5); ligar/desligar na tela ja atualiza na hora.
const PEDIPLUS_COMPANIES_REFRESH_MS = 15 * 60 * 1000;
const pediplusActiveCompanies = new Map(); // companyId → { apiKey, tipoEntrega, empresa, retirada, cidade, companyData }
const pediplusSeenOrders = new Map(); // companyId → Set<externalId>
const pediplusPendingOrders = new Map(); // companyId → Map<externalId, orderPreview>
let pediplusLastCompanyRefresh = 0;

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
}

function serviceAccount() {
  const raw = requiredEnv('FIREBASE_SERVICE_ACCOUNT_JSON');
  return JSON.parse(raw);
}

function money(value) {
  const parsed = Number(value || 0);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : 0;
}

function saoPauloHour(date = new Date()) {
  const hour = Number(new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    hour: '2-digit',
    hour12: false
  }).format(date));
  return hour % 24;
}

function rideFarePeriod(date = new Date()) {
  const hour = saoPauloHour(date);
  if (hour >= 0 && hour < 6) return 'madrugada';
  if (hour >= 18) return 'noite';
  return 'dia';
}

function nightRideActive(date = new Date()) {
  return rideFarePeriod(date) === 'madrugada';
}

function expectedFare(km) {
  const distance = Number(km || 0);
  if (!Number.isFinite(distance) || distance <= 0) return 0;
  const period = rideFarePeriod();
  if (period === 'madrugada') {
    if (distance <= 3) return 10;
    if (distance <= 5) return 14;
    if (distance <= 8) return 20;
    return money(Math.ceil(distance) * 3.5);
  }
  if (period === 'noite') {
    if (distance <= 3) return 8;
    if (distance <= 5) return 12;
    if (distance <= 8) return 17;
    return money(Math.ceil(distance) * 3);
  }
  let value;
  if (distance <= 3) value = 6.5;
  else if (distance <= 5) value = 9.5;
  else if (distance <= 8) value = 14;
  else value = Math.ceil(distance) * 2.5;
  return money(value);
}

function rideSplit(km) {
  const distance = Number(km || 0);
  const appPercent = distance > 8 ? 0.2 : 0.25;
  return {
    appPercent,
    driverPercent: money(1 - appPercent)
  };
}

function carFare(km, date = new Date()) {
  const distance = Number(km || 0);
  if (!Number.isFinite(distance) || distance <= 0) {
    return { period: rideFarePeriod(date), rate: 0, total: 0 };
  }
  const period = rideFarePeriod(date);
  const rate = period === 'madrugada' ? 8.2 : period === 'noite' ? 6.2 : 4.2;
  return { period, rate, total: money(distance * rate) };
}

function carFareLabel(fare = {}) {
  const labels = { dia: 'Dia', noite: 'Noite', madrugada: 'Madrugada' };
  return `${labels[fare.period] || 'Dia'} - R$ ${Number(fare.rate || 0).toFixed(2).replace('.', ',')}/km`;
}

function carRideSplit(total) {
  const amount = money(total);
  const driverAmount = money(amount * CAR_DRIVER_PERCENT);
  return {
    driverPercent: CAR_DRIVER_PERCENT,
    appPercent: money(1 - CAR_DRIVER_PERCENT),
    driverAmount,
    appFee: money(Math.max(0, amount - driverAmount))
  };
}

// Desde 26/10/2026 o motoboy recebe pelo menos R$ 5,00 por corrida: na faixa de
// ate 3 km (R$ 6,50) o app fica com R$ 1,50. Corridas anteriores seguem os 25%.
const RIDE_DRIVER_MIN = 5;
const RIDE_DRIVER_MIN_FROM_MS = Date.UTC(2026, 9, 26, 3, 0, 0);

function rideSplitAmounts(total, km, createdAtMs = Date.now()) {
  const amount = money(total);
  const split = rideSplit(km);
  let appFee = money(amount * split.appPercent);
  if (Number(createdAtMs || Date.now()) >= RIDE_DRIVER_MIN_FROM_MS && amount >= RIDE_DRIVER_MIN) appFee = money(Math.min(appFee, amount - RIDE_DRIVER_MIN));
  return {
    ...split,
    total: amount,
    appFee,
    driverAmount: money(Math.max(0, amount - appFee))
  };
}

// Corrida paga em dinheiro (ou Pix direto ao motoboy): a corrida finaliza na hora e a taxa
// do app vira saldo devedor do motoboy, descontado da proxima corrida paga pelo Mercado Pago
// (igual a 99). O motoboy fica sempre com pelo menos 30% da corrida em que o desconto entra.
const DEBT_MIN_DRIVER_SHARE = 0.3;
function debtCollectAmount(debtCents, total, appFee) {
  const debt = Math.max(0, Math.round(Number(debtCents) || 0));
  if (!debt) return 0;
  const room = Math.floor(money(total) * (1 - DEBT_MIN_DRIVER_SHARE) * 100) - Math.round(money(appFee) * 100);
  return money(Math.max(0, Math.min(debt, room)) / 100);
}

function driverDebtHistoryRef(driverCpf, tipo, refId) {
  return db.collection('motoboys').doc(driverCpf).collection('dividaApp').doc(`${tipo}_${String(refId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 120)}`);
}

// writer: transacao ou batch. centavos > 0 aumenta a divida; < 0 abate.
// Taxa que o Mercado Pago repassou para a MotoJa num pagamento dividido (taxa do app +
// cobranca da divida). O pagamento traz isso em fee_details ("application_fee"); alguns trazem
// marketplace_fee. null = o pagamento nao informou (ai vale o que o nosso servidor pediu).
function mpCollectedFee(payment = {}) {
  if (payment && payment.marketplace_fee !== undefined && payment.marketplace_fee !== null && Number.isFinite(Number(payment.marketplace_fee))) return money(payment.marketplace_fee);
  const fees = Array.isArray(payment?.fee_details) ? payment.fee_details.filter((fee) => /application_fee|marketplace_fee/i.test(String(fee?.type || ''))) : [];
  return fees.length ? money(fees.reduce((sum, fee) => sum + Number(fee.amount || 0), 0)) : null;
}

function recordDriverDebt(writer, driverCpf, { centavos, tipo, refId, descricao = '' }) {
  const cpf = onlyDigits(driverCpf);
  const value = Math.round(Number(centavos) || 0);
  if (cpf.length !== 11 || !value) return;
  writer.set(db.collection('motoboys').doc(cpf), {
    dividaAppCentavos: admin.firestore.FieldValue.increment(value),
    dividaAppAtualizadaEm: admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true });
  writer.set(driverDebtHistoryRef(cpf, tipo, refId), {
    tipo, refId: String(refId || ''), centavos: value, descricao: cleanText(descricao, 160),
    criadoEmMs: Date.now(), criadoEm: admin.firestore.FieldValue.serverTimestamp()
  });
}

function isOutOfConchal(value) {
  const text = normalizeText(value);
  return !!text && !text.includes('conchal');
}

const DAILY_PLAN_TYPE = 'Plano Diario MotoJa Pro';
const DAILY_PLAN_PRICE = 70;
const DAILY_PLAN_DELIVERY_FEE = 4;
const DAILY_PLAN_APP_FEE = 1;
const HALF_PLAN_TYPE = 'Plano Meio Periodo MotoJa';
const HALF_PLAN_PRICE = 40;
const HALF_PLAN_DELIVERY_FEE = 5.5;
const HALF_PLAN_APP_FEE = 1.5;
const HALF_PLAN_DURATION_MS = 5 * 60 * 60 * 1000;
// Plano Diario = o expediente da loja: abre ao ativar e fecha quando a empresa toca em
// "Finalizar expediente". Se esquecer, fecha sozinho a meia-noite.
const COMPANY_DELIVERY_RATE_PER_KM = 2.5;

function todayKeySaoPaulo(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(date);
}

function dailyPlanRef(companyId, dayKey = todayKeySaoPaulo()) {
  return db.collection('empresas').doc(companyId).collection('planosDiarios').doc(dayKey);
}

// Plano Diario Pro vale ate a empresa finalizar o expediente (ou a meia-noite). Ativacoes antigas
// (sem planoDiarioExpiraEmMs) continuam valendo ate o fim do dia delas.
function dailyPlanActivation(company = {}, now = Date.now()) {
  const until = Number(company.planoDiarioExpiraEmMs || 0);
  if (until) return until > now ? { until, planDocId: String(company.planoDiarioAtivacaoId || '') } : null;
  const today = todayKeySaoPaulo(new Date(now));
  if (company.planoDiarioAtivoDia === today) return { until: Date.parse(`${today}T23:59:59.999-03:00`), planDocId: today };
  return null;
}

// Fim automatico do expediente: a proxima meia-noite de Brasilia (03:00 UTC, sem horario de verao).
function dailyPlanEndMs(now = Date.now()) {
  const day = new Date(now);
  let end = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 3);
  if (end <= now) end += 24 * 60 * 60 * 1000;
  return end;
}

function dailyPlanInactiveError(message = 'O Plano Diario MotoJa Pro nao esta ativo agora. Abra o expediente por R$ 70,00 para liberar a taxa de R$ 4,00.') {
  const error = new Error(message);
  error.status = 403;
  error.code = 'plano_diario_inativo';
  return error;
}

// Confere o Plano Diario na transacao e marca a entrega com a ativacao e o motoboy reservado.
async function attachDailyPlan(tx, delivery, companyId, companyRef, company, message) {
  const activation = dailyPlanActivation(company);
  if (!activation || !activation.planDocId) throw dailyPlanInactiveError(message);
  const planSnap = await tx.get(companyRef.collection('planosDiarios').doc(activation.planDocId));
  if (planSnap.exists && planSnap.data()?.status && planSnap.data().status !== 'ativo') throw dailyPlanInactiveError(message);
  delivery.planoDiario = true;
  delivery.planoDiarioDia = activation.planDocId.slice(0, 10);
  delivery.planoDiarioExpiraEmMs = activation.until;
  applyPlanDriver(delivery, companyId, activation.planDocId, planSnap.exists ? planSnap.data() : {});
  return activation;
}

async function assertQuickDailyPlanRenewable(tx, delivery, companyId) {
  if (delivery.entregaNaNota && isHalfPlanDelivery(delivery.tipoEntrega)) {
    if (Number(delivery.meioPeriodoExpiraEmMs || 0) <= Date.now()) {
      const error = halfPlanInactiveError('O Plano Meio Periodo deste chamado venceu. Ative de novo e crie uma nova chamada.');
      error.code = 'plano_diario_vencido';
      throw error;
    }
    return;
  }
  if (!delivery.entregaNaNota || !isDailyPlanDelivery(delivery.tipoEntrega)) return;
  if (delivery.planoDiarioExpiraEmMs) {
    if (Number(delivery.planoDiarioExpiraEmMs) <= Date.now()) {
      const error = new Error('O Plano Diario deste chamado venceu. Ative de novo e crie uma nova chamada.');
      error.status = 403;
      error.code = 'plano_diario_vencido';
      throw error;
    }
    return;
  }
  const day = todayKeySaoPaulo();
  if (delivery.planoDiarioDia !== day) {
    const error = new Error('A diaria deste chamado venceu. Ative o plano de hoje e crie uma nova chamada.');
    error.status = 403;
    error.code = 'plano_diario_vencido';
    throw error;
  }
  const plan = await tx.get(dailyPlanRef(companyId, day));
  if (!plan.exists || plan.data().status !== 'ativo') {
    const error = new Error('O Plano Diario MotoJa Pro nao esta ativo hoje.');
    error.status = 403;
    error.code = 'plano_diario_inativo';
    throw error;
  }
}

function isFixedFoodDelivery(type) {
  return /lanche|comida|pizza|pastel|acai|sorvete|marmita|farmacia/i.test(String(type || ''));
}

function isDailyPlanDelivery(type) {
  return normalizeText(type).includes('plano diario motoja pro');
}

function isHalfPlanDelivery(type) {
  return normalizeText(type).includes('meio periodo motoja');
}

function halfPlanActiveUntil(company = {}, now = Date.now()) {
  const until = Number(company.meioPeriodoExpiraEmMs || 0);
  return until > now ? until : 0;
}

// Taxa avulsa (R$ 6,50 / R$ 16,00). Os planos sao opcionais: o limite de 5
// entregas (depois so com plano) fica DESLIGADO por padrao. Para religar,
// defina TAXA_AVULSA_LIMITE=on no Render. Ligado: cada ativacao de plano zera
// o contador e abre um novo ciclo de 5 entregas.
const TAXA_AVULSA_LIMITE = 5;
const TAXA_AVULSA_ATIVA = typeof process !== 'undefined' && process.env?.TAXA_AVULSA_LIMITE === 'on';

function companyPlanActive(company = {}, now = Date.now()) {
  return !!dailyPlanActivation(company, now) || !!halfPlanActiveUntil(company, now);
}

function taxaAvulsaStatus(company = {}, now = Date.now()) {
  const usadas = Math.max(0, Math.floor(Number(company.taxaAvulsaUsadas || 0)));
  const planoAtivo = companyPlanActive(company, now);
  if (!TAXA_AVULSA_ATIVA) return { ativo: false, usadas, limite: TAXA_AVULSA_LIMITE, restantes: null, planoAtivo, bloqueado: false };
  return {
    ativo: true,
    usadas,
    limite: TAXA_AVULSA_LIMITE,
    restantes: Math.max(0, TAXA_AVULSA_LIMITE - usadas),
    planoAtivo,
    bloqueado: !planoAtivo && usadas >= TAXA_AVULSA_LIMITE
  };
}

function usesTaxaAvulsa(delivery = {}) {
  const type = delivery.tipoEntrega;
  return isFixedFoodDelivery(type) && !isDailyPlanDelivery(type) && !isHalfPlanDelivery(type);
}

function consumeTaxaAvulsa(company, delivery) {
  if (!TAXA_AVULSA_ATIVA || !usesTaxaAvulsa(delivery)) return null;
  const status = taxaAvulsaStatus(company);
  if (status.planoAtivo) return null;
  const stops = deliveryStopCount(delivery.paradas);
  if (stops > status.restantes) {
    const error = new Error(status.restantes === 0
      ? 'Voce ja usou as 5 entregas na taxa avulsa. Para continuar chamando motoboy, ative o Plano Meio Periodo (R$ 40,00) ou o Plano Diario Pro (R$ 70,00).'
      : `Restam ${status.restantes} entrega(s) na taxa avulsa e esta chamada tem ${stops}. Diminua os pontos ou ative o Plano Meio Periodo ou o Plano Diario Pro.`);
    error.status = 403;
    error.code = 'taxa_avulsa_bloqueada';
    throw error;
  }
  return { usadas: status.usadas + stops, contadas: stops, ciclo: Number(company.taxaAvulsaCiclo || 0) };
}

function taxaAvulsaResetFields(company = {}) {
  return { taxaAvulsaUsadas: 0, taxaAvulsaCiclo: Number(company.taxaAvulsaCiclo || 0) + 1 };
}

// Planos ativados pelas empresas ficam espelhados em planosAtivados para o
// painel do dono. O dono pode reservar as entregas do plano para um motoboy:
// enquanto o plano vale, so esse motoboy ve, recebe aviso e aceita essas entregas.
function planActivationKey(companyId, planDocId) {
  return `${onlyDigits(companyId)}_${String(planDocId || '').replace(/[^0-9a-z-]/gi, '')}`;
}

function planActivationRef(key) {
  return db.collection('planosAtivados').doc(key);
}

function mirrorPlanActivation(tx, companyId, company, planDocId, plan) {
  driverPlansCache.clear();
  const daily = plan.tipo !== 'meio_periodo';
  tx.set(planActivationRef(planActivationKey(companyId, planDocId)), {
    empresaId: onlyDigits(companyId),
    empresa: cleanText(company.empresa || '', 120),
    planoDocId: planDocId,
    tipo: daily ? 'diario' : 'meio_periodo',
    tipoEntrega: plan.tipoEntrega,
    dia: plan.dia,
    valor: plan.valor,
    ativadoEmMs: plan.ativadoEmMs || Date.now(),
    expiraEmMs: plan.expiraEmMs || Date.parse(`${plan.dia}T23:59:59.999-03:00`),
    ativadoEm: admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true });
}

// Copia o motoboy reservado do plano para a entrega criada durante o plano.
function applyPlanDriver(delivery, companyId, planDocId, plan = {}) {
  delivery.planoAtivacaoChave = planActivationKey(companyId, planDocId);
  const cpf = onlyDigits(plan.motoboyExclusivoCpf);
  if (cpf.length === 11) {
    delivery.motoboyExclusivoCpf = cpf;
    delivery.motoboyExclusivoNome = cleanText(plan.motoboyExclusivoNome || '', 80);
  }
}

function deliveryReservedForOther(delivery = {}, driverCpf = '') {
  const reserved = onlyDigits(delivery.motoboyExclusivoCpf);
  return reserved.length === 11 && reserved !== onlyDigits(driverCpf);
}

function halfPlanInactiveError(message = 'O Plano Meio Periodo MotoJa nao esta ativo agora. Ative por R$ 40,00 para liberar a taxa de R$ 5,50.') {
  const error = new Error(message);
  error.status = 403;
  error.code = 'plano_diario_inativo';
  return error;
}

function isSpecialFoodDestination(value) {
  const text = normalizeText(value);
  return /martinho\s*prado|tujuguaba|iate/.test(text);
}

function requestedPlaceHint(value) {
  const raw = String(value || '').trim();
  const parts = streetNumber(raw);
  const location = parts ? raw.slice(parts.street.length) : /^(?:rua|r\.?|avenida|av\.?|estrada|rodovia|travessa)\s+/i.test(raw) ? raw.split(',').slice(1).join(',') : raw;
  const text = normalizeText(location);
  if (text.includes('arthur nogueira')) return 'artur nogueira';
  return [
    'martinho prado',
    'tujuguaba',
    'iate',
    'conchal',
    'aguai',
    'engenheiro coelho',
    'artur nogueira',
    'mogi mirim',
    'mogi guacu',
    'araras',
    'americana',
    'limeira',
    'leme',
    'pirassununga',
    'rio claro',
    'campinas',
    'cosmopolis',
    'estiva gerbi'
  ].find((hint) => new RegExp(`\\b${hint}\\b`).test(text)) || '';
}

function ensureResolvedPlaceMatches(input, resolved, label = 'Endereco') {
  const expectedPlace = requestedPlaceHint(input);
  if (!expectedPlace) return;
  if (!normalizeText(resolved).includes(expectedPlace)) {
    const error = new Error(`${label} nao conferiu com o local esperado (${expectedPlace}). Digite rua, numero, bairro e cidade e calcule novamente.`);
    error.status = 400;
    error.code = 'endereco_nao_confere_com_local_digitado';
    throw error;
  }
}

function isGpsOrigin(value) {
  return normalizeText(value).includes('gps') || normalizeText(value).includes('localizacao atual');
}

function ensureResolvedAddressIsSpecific(input, resolved, label = 'Endereco') {
  const source = normalizeText(input);
  const found = normalizeText(resolved);
  const requestedStreetOrNumber = /\d|\br\.?\b|rua|avenida|av\.?|estrada|rodovia|travessa/.test(source);
  if (!requestedStreetOrNumber) return;
  const expectedPlace = requestedPlaceHint(input);
  if (!expectedPlace) return;
  if (found.includes(expectedPlace)) return;
  const foundStreetOrNumber = /\d|\br\.?\b|rua|avenida|av\.?|estrada|rodovia|travessa/.test(found);
  if (!foundStreetOrNumber) {
    const error = new Error(`${label} ficou generico no mapa. Digite rua, numero, bairro e cidade para evitar preco errado.`);
    error.status = 400;
    error.code = 'endereco_generico_no_mapa';
    throw error;
  }
}

// Primeiro texto opcional { origem }: a cidade de onde sai a corrida nao conta como outra cidade
// (corrida dentro de Engenheiro Coelho e curta de verdade).
function ensureDistantRouteIsPlausible(distanceKm, ...texts) {
  const origin = texts[0] && typeof texts[0] === 'object' ? normalizeText(texts.shift().origem || '') : '';
  const distance = Number(distanceKm || 0);
  // Tujuguaba e Iate ficam dentro de Conchal, a menos de 10 km do centro.
  // Martinho Prado fica a ~9 km de Conchal e o mapa poe a vila em "Mogi Guacu": nao conta como distante.
  const distantPlaces = [
    'engenheiro coelho',
    'artur nogueira',
    'arthur nogueira',
    'mogi mirim',
    'mogi guacu',
    'araras',
    'americana',
    'limeira',
    'leme',
    'pirassununga',
    'rio claro',
    'campinas',
    'cosmopolis'
  ];
  // Fora do nome da rua ("Rua Mogi Mirim", "Rua Araras", "Estrada para Engenheiro Coelho" ficam em
  // Conchal) e palavra inteira ("Clemente" nao e "Leme").
  const hasDistantPlace = texts.some((text) => {
    const normalized = normalizeText(text);
    if (normalized.includes('martinho prado')) return false;
    const semRua = normalized.replace(/\b(?:rua|r\.|avenida|av\.?|travessa|tv\.?|estrada|rodovia|rod\.?|alameda|praca|largo|viela|vicinal|sitio|chacara|fazenda)\s+[^,\-\d]+/g, ' ');
    return distantPlaces.some((place) => new RegExp(`\\b${place.replace(/ /g, '\\s+')}\\b`).test(semRua) && !origin.includes(place));
  });
  if (hasDistantPlace && Number.isFinite(distance) && distance > 0 && distance < 10) {
    const error = new Error('A rota para outra cidade ficou curta demais. Confira se o endereco encontrado esta correto antes de chamar o motoboy.');
    error.status = 400;
    error.code = 'rota_distante_curta_demais';
    throw error;
  }
}

function deliveryDestinations(delivery = {}) {
  return [
    `${delivery.entrega || ''} ${delivery.entregaEncontrada || ''}`,
    ...(Array.isArray(delivery.pontosExtras)
      ? delivery.pontosExtras.map(point => `${point.digitado || ''} ${point.encontrado || ''}`)
      : [])
  ];
}

// Planos (diario e meio periodo): taxa de Conchal ou de distrito por ponto.
function planDeliveryAmounts(delivery = {}) {
  const plan = planFare(delivery.tipoEntrega);
  if (!plan) return null;
  if (delivery.entregaNaNota === true) {
    return { fare: quickDeliveryFare(delivery), appFee: quickDeliveryFare(delivery, true) };
  }
  const destinations = deliveryDestinations(delivery);
  let fare = 0;
  let appFee = 0;
  for (let index = 0; index < deliveryStopCount(delivery.paradas); index += 1) {
    const district = isSpecialFoodDestination(destinations[index] || '');
    fare += district ? plan.districtFare : plan.fare;
    appFee += district ? plan.districtAppFee : plan.appFee;
  }
  return { fare: money(fare), appFee: money(appFee) };
}

function planDeliverySplit(delivery, flatAppFee) {
  const total = money(delivery.valor);
  // Chamadas criadas antes da tabela por distrito nao tem planoAppFee: mantem a taxa antiga.
  const recorded = Number(delivery.planoAppFee);
  const appFee = money(Math.min(total, Number.isFinite(recorded) && delivery.planoAppFee !== null && delivery.planoAppFee !== undefined
    ? recorded
    : flatAppFee * deliveryStopCount(delivery.paradas)));
  return {
    appFee,
    driverAmount: money(Math.max(0, total - appFee)),
    appPercent: total ? money(appFee / total) : 0,
    driverPercent: total ? money((total - appFee) / total) : 0
  };
}

function fixedFoodDeliveryFare(delivery = {}) {
  if (delivery.entregaNaNota === true) return quickDeliveryFare(delivery);
  const deliveryStops = deliveryStopCount(delivery.paradas);
  const destinations = [
    `${delivery.entrega || ''} ${delivery.entregaEncontrada || ''}`,
    ...(Array.isArray(delivery.pontosExtras)
      ? delivery.pontosExtras.map(point => `${point.digitado || ''} ${point.encontrado || ''}`)
      : [])
  ];

  let total = 0;
  for (let index = 0; index < deliveryStops; index += 1) {
    total += isSpecialFoodDestination(destinations[index] || '') ? 16 : 6.5;
  }
  return money(total);
}

function fixedFoodDeliveryAppFee(delivery = {}) {
  if (delivery.entregaNaNota === true) return quickDeliveryFare(delivery, true);
  const deliveryStops = deliveryStopCount(delivery.paradas);
  const destinations = [
    `${delivery.entrega || ''} ${delivery.entregaEncontrada || ''}`,
    ...(Array.isArray(delivery.pontosExtras)
      ? delivery.pontosExtras.map(point => `${point.digitado || ''} ${point.encontrado || ''}`)
      : [])
  ];

  let total = 0;
  for (let index = 0; index < deliveryStops; index += 1) {
    total += isSpecialFoodDestination(destinations[index] || '') ? 2 : 1.5;
  }
  return money(total);
}

function deliverySplit(delivery = {}) {
  const total = money(delivery.valor);
  if (delivery.tipo === 'servico_exclusivo' || normalizeText(delivery.tipoEntrega).includes('exclusivo')) {
    return {
      appFee: money(Math.min(total, 20)),
      driverAmount: money(Math.max(0, Math.min(total, 50))),
      appPercent: total ? money(20 / total) : 0,
      driverPercent: total ? money(50 / total) : 0
    };
  }
  if (isDailyPlanDelivery(delivery.tipoEntrega)) return planDeliverySplit(delivery, DAILY_PLAN_APP_FEE);
  if (isHalfPlanDelivery(delivery.tipoEntrega)) return planDeliverySplit(delivery, HALF_PLAN_APP_FEE);
  if (isFixedFoodDelivery(delivery.tipoEntrega)) {
    const appFee = fixedFoodDeliveryAppFee(delivery);
    return {
      appFee: money(Math.min(total, appFee)),
      driverAmount: money(Math.max(0, total - appFee)),
      appPercent: total ? money(appFee / total) : 0,
      driverPercent: total ? money((total - appFee) / total) : 0
    };
  }
  const appPercent = isOutOfConchal(delivery.entregaEncontrada || delivery.entrega) ? 0.2 : 0.25;
  return {
    appFee: money(total * appPercent),
    driverAmount: money(total * (1 - appPercent)),
    appPercent,
    driverPercent: money(1 - appPercent)
  };
}

function isPricedDeliveryType(type) {
  const value = normalizeText(type);
  return !!value && value !== 'delivery / encomendas';
}

function expectedDeliveryFare(distanceKm, stops = 1, type = '', delivery = {}) {
  if (delivery.entregaNaNota === true && (isFixedFoodDelivery(type) || isDailyPlanDelivery(type) || isHalfPlanDelivery(type))) return quickDeliveryFare(delivery);
  const distance = Number(distanceKm || 0);
  const deliveryStops = deliveryStopCount(stops);
  if (!Number.isFinite(distance) || distance <= 0) return 0;

  if (isDailyPlanDelivery(type) || isHalfPlanDelivery(type)) {
    return planDeliveryAmounts({ ...delivery, paradas: deliveryStops, tipoEntrega: type }).fare;
  }

  if (isFixedFoodDelivery(type)) {
    return fixedFoodDeliveryFare({ ...delivery, paradas: deliveryStops, tipoEntrega: type });
  }

  return money(Math.ceil(distance) * COMPANY_DELIVERY_RATE_PER_KM);
}

function deliveryStopCount(stops = 1) {
  const count = Math.floor(Number(stops || 1));
  if (!Number.isFinite(count)) return 1;
  return Math.min(30, Math.max(1, count));
}

function validCoordinate(point) {
  return point
    && Number.isFinite(Number(point.lat))
    && Number.isFinite(Number(point.lon))
    && Math.abs(Number(point.lat)) <= 90
    && Math.abs(Number(point.lon)) <= 180;
}

function ensureRoutePoints(points = []) {
  if (!Array.isArray(points) || points.length < 2 || points.some((point) => !validCoordinate(point))) {
    const error = new Error('Coordenadas invalidas para conferir a rota.');
    error.status = 400;
    error.code = 'coordenadas_invalidas';
    throw error;
  }
}

function geoJsonLineToLatLon(geometry = {}) {
  const coordinates = geometry.coordinates || [];
  const line = geometry.type === 'MultiLineString' ? coordinates.flat() : coordinates;
  return Array.isArray(line)
    ? line
      .filter((coord) => Array.isArray(coord) && coord.length >= 2)
      .map(([lon, lat]) => [Number(lat), Number(lon)])
      .filter(([lat, lon]) => Number.isFinite(lat) && Number.isFinite(lon))
    : [];
}

async function calculateGeoapifyRoute(points = []) {
  if (!GEOAPIFY_API_KEY) {
    const error = new Error('Geoapify nao configurado no backend.');
    error.code = 'geoapify_nao_configurado';
    throw error;
  }
  const waypoints = points.map((point) => `${Number(point.lat)},${Number(point.lon)}`).join('|');
  const url = `https://api.geoapify.com/v1/routing?waypoints=${encodeURIComponent(waypoints)}&mode=drive&apiKey=${GEOAPIFY_API_KEY}`;
  const response = await fetch(url);
  if (!response.ok) {
    const error = new Error('Nao consegui conferir a rota no servidor. Tente novamente.');
    error.status = 502;
    error.code = 'rota_backend_falhou';
    throw error;
  }
  const data = await response.json();
  const feature = data.features?.[0] || {};
  const meters = feature.properties?.distance;
  if (!Number.isFinite(Number(meters)) || Number(meters) <= 0) {
    const error = new Error('Rota nao encontrada para os pontos informados.');
    error.status = 400;
    error.code = 'rota_backend_nao_encontrada';
    throw error;
  }
  return { km: money(Number(meters) / 1000), durationSeconds: Number(feature.properties?.time) || null, geometry: geoJsonLineToLatLon(feature.geometry), provider: 'geoapify' };
}

async function calculateOsrmRoute(points = [], { passos = false } = {}) {
  const coords = points.map((point) => `${Number(point.lon)},${Number(point.lat)}`).join(';');
  const url = `https://router.project-osrm.org/route/v1/driving/${coords}?overview=full&geometries=geojson${passos ? '&steps=true' : ''}`;
  const response = await fetch(url);
  if (!response.ok) {
    const error = new Error('OSRM nao conseguiu conferir a rota agora.');
    error.status = 502;
    error.code = 'osrm_falhou';
    throw error;
  }
  const data = await response.json();
  const route = data.routes?.[0] || {};
  const meters = route.distance;
  if (!Number.isFinite(Number(meters)) || Number(meters) <= 0) {
    const error = new Error('OSRM nao encontrou rota para os pontos informados.');
    error.status = 400;
    error.code = 'osrm_rota_nao_encontrada';
    throw error;
  }
  const result = { km: money(Number(meters) / 1000), durationSeconds: Number(route.duration) || null, geometry: geoJsonLineToLatLon(route.geometry), provider: 'osrm' };
  return passos ? { ...result, passos: osrmRouteSteps(route) } : result;
}

async function calculateRoute(points = [], { passos = false } = {}) {
  ensureRoutePoints(points);

  // Navegacao do motoboy: a linha no mapa e as curvas faladas vem da mesma rota (OSRM).
  // So cai no Geoapify (sem curvas) se o OSRM falhar; assim nao gasta a cota a cada GPS.
  if (passos) {
    try {
      return await calculateOsrmRoute(points, { passos: true });
    } catch (_) {
      return calculateGeoapifyRoute(points);
    }
  }

  const results = await Promise.allSettled([
    calculateGeoapifyRoute(points),
    calculateOsrmRoute(points)
  ]);
  const geoapify = results[0].status === 'fulfilled' ? results[0].value : null;
  const osrm = results[1].status === 'fulfilled' ? results[1].value : null;
  if (geoapify) return { ...geoapify, fallbackAvailable: !!osrm };
  if (osrm) return { ...osrm, fallbackUsed: true };

  const error = results.find((result) => result.status === 'rejected')?.reason || new Error('Rota nao encontrada.');
  error.status = error.status || 502;
  throw error;
}

async function calculateRouteDistanceKm(points = []) {
  const route = await calculateRoute(points);
  return route.km;
}

function onlyDigits(value) {
  return String(value || '').replace(/\D/g, '');
}

function validCpf(value) {
  const cpf = onlyDigits(value);
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false;
  const digit = (length) => {
    let sum = 0;
    for (let index = 0; index < length; index += 1) sum += Number(cpf[index]) * (length + 1 - index);
    const remainder = (sum * 10) % 11;
    return remainder === 10 ? 0 : remainder;
  };
  return digit(9) === Number(cpf[9]) && digit(10) === Number(cpf[10]);
}

function validBirthDate(value) {
  const text = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const birth = new Date(`${text}T12:00:00Z`);
  if (Number.isNaN(birth.getTime()) || birth.toISOString().slice(0, 10) !== text) return null;
  const today = new Date();
  let age = today.getUTCFullYear() - birth.getUTCFullYear();
  const month = today.getUTCMonth() - birth.getUTCMonth();
  if (month < 0 || (month === 0 && today.getUTCDate() < birth.getUTCDate())) age -= 1;
  return age >= 13 && age <= 120 ? { text, age } : null;
}

function validDeviceId(value) {
  const id = String(value || '').trim();
  return /^[a-zA-Z0-9_-]{20,100}$/.test(id) ? id : '';
}

function cleanText(value, max = 200) {
  return String(value || '')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[character]);
}

function parseBrazilianMoney(value) {
  const raw = String(value || '').replace(/[^0-9,.-]/g, '');
  if (!raw) return 0;
  const normalized = raw.includes(',')
    ? raw.replace(/\./g, '').replace(',', '.')
    : raw;
  return money(normalized);
}

function incomingOrderText(body = {}) {
  const candidates = [
    body.text,
    body.message,
    body.data?.message?.conversation,
    body.data?.message?.extendedTextMessage?.text,
    body.data?.message?.imageMessage?.caption,
    body.payload?.text
  ];
  const text = candidates.find((value) => typeof value === 'string' && value.trim());
  return String(text || '').replace(/\r/g, '').trim().slice(0, 12000);
}

function parseMessageOrder(text) {
  const source = String(text || '').replace(/\r/g, '').trim();
  const lines = source.split('\n').map((line) => line.trim()).filter(Boolean);
  const findValue = (labels) => {
    const pattern = new RegExp(`^(?:${labels})\\s*[:#-]?\\s*(.+)$`, 'i');
    const found = lines.map((line) => line.match(pattern)).find(Boolean);
    return cleanText(found?.[1] || '', 400);
  };
  const moneyMatches = [...source.matchAll(/(?:total(?:\s+do\s+pedido)?|valor(?:\s+do\s+pedido)?)\s*[:=-]?\s*R?\$?\s*([0-9.]+(?:,[0-9]{1,2})?)/gi)];
  const total = parseBrazilianMoney(moneyMatches.at(-1)?.[1] || '');
  const itemLines = lines.filter((line) => /^\d+\s*[xX]\s+/.test(line) || /^[-*]\s+\d+\s*[xX]?\s*/.test(line));
  const orderId = findValue('pedido|n[uú]mero(?:\s+do\s+pedido)?|order') || cleanText(source.match(/#\s*([A-Za-z0-9_-]{2,40})/)?.[1] || '', 80);
  const customer = findValue('cliente|nome') || '';
  const address = findValue('endere[cç]o(?:\s+de\s+entrega)?|entrega|destino') || '';
  const neighborhood = findValue('bairro') || '';
  const phone = onlyDigits(findValue('telefone|whatsapp|celular')).slice(-11);
  const deliveryFee = parseBrazilianMoney(findValue('taxa(?:\s+de\s+entrega)?|frete'));
  const storeFee = parseBrazilianMoney(findValue('taxa(?:\s+da\s+loja|\s+da\s+plataforma)|comiss[aã]o'));
  return {
    orderId,
    customer,
    phone,
    address,
    neighborhood,
    items: itemLines.map((line) => cleanText(line.replace(/^[-*]\s*/, ''), 250)).slice(0, 80),
    total,
    deliveryFee,
    storeFee,
    rawText: source.slice(0, 12000),
    valid: !!(address && total > 0),
    missing: [!address ? 'endereco' : '', total <= 0 ? 'valor_total' : ''].filter(Boolean)
  };
}

function orderAmounts(total, commissionPercent) {
  const gross = money(total);
  const percent = Math.max(0, Math.min(100, Number(commissionPercent || 0)));
  const commission = money(gross * percent / 100);
  return { gross, commissionPercent: percent, commission, net: money(Math.max(0, gross - commission)) };
}

function formatMessageOrder(order, amounts, companyName) {
  return [
    '*NOVO PEDIDO - NEXUS MOTOJA*',
    companyName ? `Empresa: ${companyName}` : '',
    order.orderId ? `Pedido: ${order.orderId}` : '',
    order.customer ? `Cliente: ${order.customer}` : '',
    order.phone ? `WhatsApp: ${order.phone}` : '',
    `Endereco: ${order.address}`,
    order.items.length ? `Itens:\n${order.items.map((item) => `- ${item}`).join('\n')}` : '',
    `Total: ${amounts.gross.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}`,
    `Taxa da empresa (${amounts.commissionPercent.toLocaleString('pt-BR')}%): -${amounts.commission.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}`,
    `Valor liquido: ${amounts.net.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}`
  ].filter(Boolean).join('\n\n');
}

async function sendEvolutionText(number, text) {
  const baseUrl = String(process.env.EVOLUTION_API_URL || '').replace(/\/$/, '');
  const apiKey = String(process.env.EVOLUTION_API_KEY || '').trim();
  const instance = String(process.env.EVOLUTION_INSTANCE || '').trim();
  if (!baseUrl || !apiKey || !instance || !number) {
    return { sent: false, reason: 'evolution_nao_configurada' };
  }
  // OTPs and existing automatic notices must not be mistaken for a human reply.
  automaticWhatsappMessages.set(hashSecret(`${number}:${text}`), Date.now() + 120000);
  if (automaticWhatsappMessages.size > 500) automaticWhatsappMessages.delete(automaticWhatsappMessages.keys().next().value);
  const response = await fetch(`${baseUrl}/message/sendText/${encodeURIComponent(instance)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', apikey: apiKey },
    body: JSON.stringify({ number, text }),
    signal: AbortSignal.timeout(15000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.message || data.error || `Evolution API respondeu ${response.status}.`);
    error.status = 502;
    error.code = 'evolution_envio_falhou';
    throw error;
  }
  return { sent: true, id: data.key?.id || data.messageId || '' };
}

async function sendEvolutionGroupMessage(groupJid, text) {
  return sendEvolutionText(groupJid, text);
}

const CAPTURE_PLATFORMS = new Set(['anotaai', 'beefood', 'ifood', 'seucomercio']);
const CAPTURE_SOURCES = new Set(['whatsapp', 'extension', 'print', 'api']);

function capturePlatform(value) {
  const platform = normalizeText(value).replace(/[^a-z]/g, '');
  return CAPTURE_PLATFORMS.has(platform) ? platform : '';
}

function captureSource(value, platform) {
  // SeuComercioAqui envia os pedidos direto pela API, ja estruturados.
  if (platform === 'seucomercio') return 'api';
  const source = normalizeText(value).replace(/[^a-z]/g, '');
  if (CAPTURE_SOURCES.has(source)) return source;
  return platform === 'anotaai' ? 'whatsapp' : 'extension';
}

function defaultCaptureConfig(platform) {
  return {
    active: false,
    autoDispatch: false,
    commissionPercent: 0,
    deliveryType: 'Lanche / pizza / pastel / marmita',
    captureMode: platform === 'anotaai' ? 'whatsapp' : platform === 'seucomercio' ? 'api' : 'extension',
    connected: false,
    updatedAtMs: 0
  };
}

function companyCaptureConfig(company = {}, platform) {
  const saved = company.captureIntegrations?.[platform] || {};
  return {
    ...defaultCaptureConfig(platform),
    active: saved.active === true,
    autoDispatch: saved.autoDispatch === true,
    commissionPercent: Math.max(0, Math.min(100, Number(saved.commissionPercent || 0))),
    deliveryType: cleanText(saved.deliveryType || 'Lanche / pizza / pastel / marmita', 80),
    captureMode: captureSource(saved.captureMode, platform),
    connected: saved.connected === true,
    instanceName: cleanText(saved.instanceName || '', 120),
    updatedAtMs: Number(saved.updatedAtMs || 0)
  };
}

function captureSecretField(platform, source) {
  return `${platform}_${source}`.replace(/[^a-z_]/g, '');
}

function captureSecretHash(company = {}, platform, source) {
  return company.captureSecretHashes?.[captureSecretField(platform, source)] || '';
}

function normalizeCapturedOrder(platform, source, body = {}) {
  const supplied = body.order && typeof body.order === 'object' ? body.order : body;
  const parsed = parseMessageOrder(incomingOrderText(body) || supplied.rawText || '');
  const items = Array.isArray(supplied.items)
    ? supplied.items.slice(0, 80).map((item) => cleanText(typeof item === 'string' ? item : `${item.quantity || item.quantidade || 1}x ${item.name || item.nome || ''}`, 250)).filter(Boolean)
    : parsed.items;
  const orderTotal = money(supplied.orderTotal || supplied.total || supplied.valorTotal || parsed.total);
  const externalId = cleanText(supplied.externalId || supplied.orderId || supplied.pedidoId || parsed.orderId || '', 100);
  const customer = cleanText(supplied.customer || supplied.customerName || supplied.cliente || parsed.customer || '', 120);
  const address = cleanText(supplied.address || supplied.deliveryAddress || supplied.endereco || parsed.address || '', 350);
  const neighborhood = cleanText(supplied.neighborhood || supplied.bairro || parsed.neighborhood || '', 120);
  const phone = onlyDigits(supplied.phone || supplied.customerPhone || supplied.telefone || parsed.phone).slice(-11);
  return {
    platform,
    source,
    externalId,
    customer,
    phone,
    address,
    neighborhood,
    items,
    orderTotal,
    platformDeliveryFee: money(supplied.deliveryFee || supplied.taxaEntrega || parsed.deliveryFee),
    declaredStoreFee: money(supplied.storeFee || supplied.taxaLoja || parsed.storeFee),
    note: cleanText(supplied.note || supplied.observacao || '', 300),
    rawText: cleanText(supplied.rawText || incomingOrderText(body), 12000),
    receivedAtMs: Date.now()
  };
}

function capturedOrderMissing(order = {}, options = {}) {
  const requireCustomerPhone = options.requireCustomerPhone !== false;
  return [
    !order.customer ? 'nome do cliente' : '',
    requireCustomerPhone && onlyDigits(order.phone).length < 10 ? 'WhatsApp do cliente' : '',
    !order.address ? 'endereco de entrega' : '',
    Number(order.orderTotal || 0) <= 0 ? 'valor total' : ''
  ].filter(Boolean);
}

function capturedOrderAmounts(order, config) {
  const amounts = orderAmounts(order.orderTotal, config.commissionPercent);
  return {
    productTotal: amounts.gross,
    companyCommissionPercent: amounts.commissionPercent,
    companyCommission: amounts.commission,
    storeNetAmount: amounts.net,
    platformDeliveryFee: money(order.platformDeliveryFee),
    declaredStoreFee: money(order.declaredStoreFee)
  };
}

function captureFingerprint(companyId, order = {}) {
  const identity = order.externalId
    ? `${order.platform}:${order.externalId}`
    : `${order.platform}:${order.source}:${normalizeText(order.rawText || `${order.customer}|${order.address}|${order.orderTotal}`)}`;
  return crypto.createHash('sha256').update(`${companyId}:${identity}`).digest('hex');
}

function captureOrderRef(companyId, order) {
  return db.collection('empresas').doc(companyId).collection('pedidosCapturados').doc(captureFingerprint(companyId, order));
}

async function geocodeCapturedAddress(value, referencePoint = null) {
  if (!GEOAPIFY_API_KEY) {
    const error = new Error('Mapa nao configurado no servidor.');
    error.status = 503;
    error.code = 'geoapify_nao_configurado';
    throw error;
  }
  const address = cleanText(value, 300);
  const normalizedAddress = address
    .replace(/\bzanochett?a\b/gi, 'Zancheta')
    .replace(/\bzanchett?a\b/gi, 'Zancheta');
  const placeHint = requestedPlaceHint(normalizedAddress);
  const queries = addressSearchVariants(normalizedAddress, placeHint || 'Conchal').map(query => requestedPlaceHint(query) ? query : `${query}, Conchal, SP, Brasil`);
  for (const query of queries) {
  const params = new URLSearchParams({
    text: query,
    lang: 'pt',
    limit: '5',
    bias: 'proximity:-47.172,-22.330',
    apiKey: GEOAPIFY_API_KEY
  });
  if (!placeHint) params.set('filter', 'rect:-47.45,-22.75,-46.75,-22.15');
  const data = await searchMapAddress({ text: query, apiKey: GEOAPIFY_API_KEY, filter: params.get('filter') || '', bias: params.get('bias'), city: placeHint || 'Conchal' });
  const features = Array.isArray(data.features) ? data.features : [];
  if (!features.length) continue;

  const candidates = features.filter(feature => {
    const props = feature.properties || {};
    const location = ['martinho prado', 'tujuguaba', 'iate'].includes(placeHint) ? `${props.city || ''} ${props.district || ''} ${props.suburb || ''} ${props.formatted || ''}` : props.city || props.county || props.formatted;
    return addressFeatureMatches(address, props) && normalizeText(location).replace(/-/g, ' ').includes(placeHint || 'conchal');
  }).map((feature) => {
    const properties = feature.properties || {};
    return {
      lat: Number(properties.lat ?? feature.geometry?.coordinates?.[1]),
      lon: Number(properties.lon ?? feature.geometry?.coordinates?.[0]),
      text: cleanText(properties.formatted || properties.address_line2 || query, 300)
    };
  }).filter(validCoordinate);
  if (!candidates.length) continue;

  const matching = candidates.filter((candidate) => {
    try {
      ensureResolvedPlaceMatches(address, candidate.text, 'Endereco');
      ensureResolvedAddressIsSpecific(address, candidate.text, 'Endereco');
      return true;
    } catch {
      return false;
    }
  });
  const usable = matching.length ? matching : candidates;
  const result = validCoordinate(referencePoint)
    ? usable.slice().sort((a, b) => coordinateDistanceKm(referencePoint, a) - coordinateDistanceKm(referencePoint, b))[0]
    : usable[0];
  ensureResolvedPlaceMatches(address, result.text, 'Endereco');
  ensureResolvedAddressIsSpecific(address, result.text, 'Endereco');
  return result;
  }
  throw Object.assign(new Error(`Nao consegui confirmar a rua e o numero de ${address}. Confira o endereco e calcule novamente.`), { status: 422, code: 'endereco_nao_localizado' });
}

async function dispatchCapturedOrder(companyId, company, orderRef, captured, config) {
  const missing = capturedOrderMissing(captured, {
    requireCustomerPhone: config.requireCustomerPhone !== false
  });
  if (missing.length) {
    const error = new Error(`Confira antes de chamar: ${missing.join(', ')}.`);
    error.status = 422;
    error.code = 'pedido_incompleto';
    throw error;
  }
  if (!company.retirada) {
    const error = new Error('Cadastre o endereco de retirada da empresa antes de ligar o envio automatico.');
    error.status = 422;
    error.code = 'retirada_empresa_obrigatoria';
    throw error;
  }
  if (!isPricedDeliveryType(config.deliveryType)) {
    const error = new Error('Escolha um tipo de entrega com preco definido.');
    error.status = 422;
    error.code = 'tipo_entrega_sem_preco';
    throw error;
  }

  const [pickup, destination] = await Promise.all([
    geocodeCapturedAddress(company.retirada),
    geocodeCapturedAddress(`${captured.address}${captured.neighborhood ? `, ${captured.neighborhood}` : ''}`)
  ]);
  const km = await calculateRouteDistanceKm([pickup, destination]);
  ensureDistantRouteIsPlausible(km, { origem: `${company.retirada || ''} ${pickup.text || ''}` }, captured.address, destination.text);
  const delivery = deliveryPublicData({
    clientRequestId: config.clientRequestId || `cap_${orderRef.id.slice(0, 60)}`,
    empresa: company.empresa || 'Empresa',
    responsavel: company.responsavel || company.empresa || 'Responsavel',
    telefoneEmpresa: companyId,
    telefoneContato: company.telefoneContato || companyId,
    tipoEntrega: config.deliveryType,
    retirada: company.retirada,
    retiradaEncontrada: pickup.text,
    retiradaLat: pickup.lat,
    retiradaLon: pickup.lon,
    retiradaMapa: `https://www.google.com/maps?q=${pickup.lat},${pickup.lon}`,
    entrega: captured.address,
    entregaEncontrada: destination.text,
    entregaLat: destination.lat,
    entregaLon: destination.lon,
    recebedor: captured.customer,
    telefoneRecebedor: captured.phone,
    descricao: captured.items.join(', ').slice(0, 500) || `Pedido ${captured.externalId || captured.platform}`,
    observacao: `Capturado de ${captured.platform}${captured.externalId ? ` - pedido ${captured.externalId}` : ''}${captured.note ? ` - ${captured.note}` : ''}`.slice(0, 500),
    integracaoOrigem: captured.platform,
    integracaoPedidoId: captured.externalId || orderRef.id.slice(0, 70),
    integracaoPedidoRecebidoEm: String(captured.receivedAtMs || Date.now()),
    paradas: 1,
    km
  });
  delivery.valor = expectedDeliveryFare(delivery.km, 1, delivery.tipoEntrega, delivery);
  delivery.precoLabel = isFixedFoodDelivery(delivery.tipoEntrega)
    ? 'Tabela de alimentos Nexus MotoJa'
    : 'R$ 2,50 por km';
  if (!delivery.valor) {
    const error = new Error('Nao consegui calcular o valor da entrega.');
    error.status = 422;
    error.code = 'valor_entrega_invalido';
    throw error;
  }

  const deliveryRef = db.collection('entregas').doc(delivery.clientRequestId);
  let created = false;
  let actualDeliveryId = deliveryRef.id;
  await db.runTransaction(async (tx) => {
    created = false;
    const [existingDelivery, companySnap, capturedSnap] = await Promise.all([
      tx.get(deliveryRef),
      tx.get(db.collection('empresas').doc(companyId)),
      tx.get(orderRef)
    ]);
    const saved = capturedSnap.data() || {};
    const linkedId = saved.deliveryId || saved.entregaId;
    if (linkedId) {
      const linked = linkedId === deliveryRef.id ? existingDelivery : await tx.get(db.collection('entregas').doc(linkedId));
      if (!linked.exists || linked.data().empresaId !== companyId) {
        const error = new Error('Pedido com vinculo de entrega inconsistente. O suporte precisa conferir antes de reenviar.');
        error.status = 409;
        throw error;
      }
      actualDeliveryId = linkedId;
      return;
    }
    if (config.integrationPreview && capturedSnap.exists && !isUnsentLegacyImport(saved)) {
      const error = new Error('Pedido ja processado ou cancelado. Confira o historico antes de reenviar.');
      error.status = 409;
      throw error;
    }
    if (existingDelivery.exists) {
      if (existingDelivery.data().empresaId !== companyId) {
        const error = new Error('Identificador de entrega indisponivel. Fale com o suporte.');
        error.status = 409;
        throw error;
      }
      return;
    }
    const latestCompany = companySnap.data() || {};
    if (companyStatus(latestCompany) !== 'aprovada') {
      const error = new Error('Empresa precisa estar aprovada para chamar motoboy.');
      error.status = 403;
      throw error;
    }
    const balance = companyBalance(latestCompany);
    if (balance.disponivel < delivery.valor) {
      const error = new Error('Saldo insuficiente para chamar o motoboy. O pedido ficou na fila para revisao.');
      error.status = 402;
      error.code = 'saldo_insuficiente';
      throw error;
    }
    if (isDailyPlanDelivery(delivery.tipoEntrega)) {
      await attachDailyPlan(tx, delivery, companyId, db.collection('empresas').doc(companyId), latestCompany, 'O Plano Diario precisa estar ativo agora. O pedido ficou na fila.');
    }
    if (isHalfPlanDelivery(delivery.tipoEntrega)) {
      const until = halfPlanActiveUntil(latestCompany);
      if (!until) throw halfPlanInactiveError('O Plano Meio Periodo precisa estar ativo agora. O pedido ficou na fila.');
      delivery.meioPeriodo = true;
      delivery.meioPeriodoAtivacaoId = latestCompany.meioPeriodoAtivacaoId || '';
      delivery.meioPeriodoExpiraEmMs = until;
      if (delivery.meioPeriodoAtivacaoId) {
        const halfSnap = await tx.get(db.collection('empresas').doc(companyId).collection('planosDiarios').doc(delivery.meioPeriodoAtivacaoId));
        applyPlanDriver(delivery, companyId, delivery.meioPeriodoAtivacaoId, halfSnap.exists ? halfSnap.data() : {});
      }
    }
    if (isDailyPlanDelivery(delivery.tipoEntrega) || isHalfPlanDelivery(delivery.tipoEntrega)) {
      delivery.planoAppFee = planDeliveryAmounts(delivery).appFee;
    }
    const taxaAvulsa = consumeTaxaAvulsa(latestCompany, delivery);
    if (taxaAvulsa) {
      delivery.taxaAvulsaContada = taxaAvulsa.contadas;
      delivery.taxaAvulsaCiclo = taxaAvulsa.ciclo;
    }
    const nextReserved = money(balance.reservado + delivery.valor);
    tx.set(companySnap.ref, { reservado: nextReserved, ...(taxaAvulsa ? { taxaAvulsaUsadas: taxaAvulsa.usadas } : {}), atualizadaEm: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    tx.set(ledgerRef(companyId), {
      tipo: 'reserva', origem: 'pedido_capturado', entregaId: deliveryRef.id, valor: delivery.valor,
      saldoAntes: balance.saldo, saldoDepois: balance.saldo, reservadoAntes: balance.reservado,
      reservadoDepois: nextReserved, criadoEm: admin.firestore.FieldValue.serverTimestamp()
    });
    tx.set(deliveryRef, {
      ...delivery,
      empresaId: companyId,
      bairroEntrega: bairroFromAddress(delivery.entregaEncontrada || delivery.entrega),
      tipo: 'entrega_empresarial', status: 'pendente', confirmacaoEmpresaVersao: (latestCompany.pagamentoModo === 'mercadopago') ? 1 : 0, pagamento: 'saldo_pre_pago_empresa',
      saldoReservado: delivery.valor,
      pedidoProduto: capturedOrderAmounts(captured, config),
      capturaPedidoId: orderRef.id,
      criadaEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    });
    tx.set(orderRef, {
      origem: captured.platform,
      pedidoId: captured.externalId || orderRef.id,
      recebidoEmMs: Number(captured.receivedAtMs || Date.now()),
      enderecoEntrega: captured.address,
      cliente: captured.customer,
      telefoneCliente: captured.phone,
      valorPedido: money(captured.orderTotal),
      status: 'enviado_motoboy', deliveryId: deliveryRef.id, deliveryFare: delivery.valor,
      routeKm: delivery.km, dispatchedAtMs: Date.now(),
      atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    created = true;
  });

  if (created) {
    emitSupportOperationsRefresh();
    Promise.allSettled([
      notifyTelegramAboutDelivery(deliveryRef.id, delivery),
      notifyDriversAboutDelivery(deliveryRef.id, delivery)
    ]).catch((error) => console.error('captured delivery notifications failed', error));
  }
  return { deliveryId: actualDeliveryId, deliveryFare: delivery.valor, km: delivery.km, created };
}

function normalizeText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

const RIDE_CITY_CENTERS = {
  conchal: { lat: -22.3308, lon: -47.1724, label: 'Conchal' },
  aguai: { lat: -22.0572, lon: -46.9781, label: 'Aguai' },
  engenheiro_coelho: { lat: -22.48805, lon: -47.21572, label: 'Engenheiro Coelho' },
  // Praca Barao de Araras (centro). Fica a ~22 km de Conchal: cada GPS cai na cidade mais perto.
  araras: { lat: -22.3569, lon: -47.3842, label: 'Araras' }
};

// "Rua Araras" e "Avenida Conchal" sao nomes de rua: tira o nome da rua antes de procurar a cidade no texto.
function withoutStreetNames(normalized) {
  return String(normalized || '').replace(/\b(?:rua|r\.|avenida|av\.?|travessa|tv\.?|estrada|rodovia|rod\.?|alameda|praca|largo|viela|vicinal|sitio|chacara|fazenda)\s+[^,\-\d]+/g, ' ');
}
const mentionsAraras = (normalized) => /\bararas\b/.test(withoutStreetNames(normalized));
// Estiva Gerbi fica quase a mesma distancia de Conchal e de Aguai; quem chama de
// la e atendido pelos motoboys de Conchal.
const ESTIVA_GERBI_CENTER = { lat: -22.2708, lon: -46.9478 };

function canonicalRideCity(value, fallback = 'conchal') {
  // O valor salvo e "engenheiro_coelho": sem trocar o _ ele caia em Conchal.
  const city = normalizeText(value).replace(/_/g, ' ');
  if (city.includes('engenheiro coelho') || /\beng\.?\s*coelho\b/.test(city)) return 'engenheiro_coelho';
  if (city.includes('aguai')) return 'aguai';
  if (city.includes('conchal')) return 'conchal';
  if (/\bararas\b/.test(city)) return 'araras';
  return fallback;
}

function rideCityLabel(value) {
  return RIDE_CITY_CENTERS[canonicalRideCity(value)]?.label || 'Conchal';
}

// O motoboy recebe corridas e entregas so da cidade onde o GPS dele esta, marcada ao
// ficar Disponivel. Quem ainda nao mandou a localizacao fica em Conchal, o mercado original.
function driverRideCities(driver = {}) {
  // GPS fora das cidades atendidas (ex.: Limeira): nao recebe chamada de nenhuma.
  if (driver.cidadeGps === 'fora') return noServedCities();
  return onlyServedCity(canonicalRideCity(driver.cidadeGps, 'conchal'));
}

// O que o motoboy quer receber (botoes "Moto táxi" e "Entregas" no inicio do app).
// Os dois ligados por padrao. Entrega avulsa de cliente conta como entrega.
function driverServices(driver = {}) {
  return {
    corrida: driver.servicosAtivos?.corrida !== false,
    entrega: driver.servicosAtivos?.entrega !== false
  };
}

function rideServiceKind(ride = {}) {
  return isStandaloneDelivery(ride) ? 'entrega' : 'corrida';
}

function driverWantsRide(driver = {}, ride = {}) {
  return !!driverRideCities(driver)[rideOperatingCity(ride)] && driverServices(driver)[rideServiceKind(ride)];
}

function driverWantsDeliveryIn(driver = {}, city = '') {
  return !!driverRideCities(driver)[city] && driverServices(driver).entrega;
}

function rideOperatingCity(ride = {}) {
  // Corridas antigas nao tinham cidade e pertencem ao mercado original de Conchal.
  return canonicalRideCity(ride.cidadeOperacao, 'conchal');
}

function coordinateDistanceKm(a, b) {
  const lat1 = Number(a?.lat);
  const lon1 = Number(a?.lon);
  const lat2 = Number(b?.lat);
  const lon2 = Number(b?.lon);
  if (![lat1, lon1, lat2, lon2].every(Number.isFinite)) return Infinity;
  const toRad = (degrees) => degrees * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

// Raio da cidade atendida (zona urbana e sitios em volta) para dizer de onde a corrida e.
const RIDE_CITY_LOCAL_KM = 12;
// Ate onde o GPS do motoboy conta como "dentro" da cidade (zona urbana, sitios e distritos).
const DRIVER_CITY_KM = 15;

function servedCityWithin(point = {}, maxKm) {
  if (!Number.isFinite(point.lat) || !Number.isFinite(point.lon) || !point.lat || !point.lon) return '';
  const nearest = Object.entries(RIDE_CITY_CENTERS)
    .map(([city, center]) => ({ city, km: coordinateDistanceKm(point, center) }))
    .sort((a, b) => a.km - b.km)[0];
  return nearest && nearest.km <= maxKm ? nearest.city : '';
}

function textRideCity(value) {
  const text = normalizeText(value);
  if (mentionsAraras(text)) return 'araras';
  if (text.includes('engenheiro coelho') || /\beng\.?\s*coelho\b/.test(text)) return 'engenheiro_coelho';
  if (text.includes('aguai')) return 'aguai';
  if (text.includes('conchal')) return 'conchal';
  return '';
}

// Coleta numa cidade de fora (ex.: Artur Nogueira) para uma cidade atendida (ex.: Conchal): a cidade da
// entrega, que manda o motoboy buscar e voltar ('' quando nao e o caso). Mesma regra do app do cliente.
function pickupOutsideDestinationCity(ride = {}) {
  if (!cidadeDeForaDoEndereco(ride.origemEncontrada, ride.origemDigitada || ride.origem)) return '';
  return servedCityWithin({ lat: Number(ride.destinoLat), lon: Number(ride.destinoLon) }, RIDE_CITY_LOCAL_KM);
}

function inferNewRideOperatingCity(ride = {}, requested = '') {
  const originText = normalizeText([
    ride.origem,
    ride.origemDigitada,
    ride.origemEncontrada
  ].filter(Boolean).join(' '));
  const origin = { lat: Number(ride.origemLat), lon: Number(ride.origemLon) };
  if (originText.includes('estiva gerbi') || coordinateDistanceKm(origin, ESTIVA_GERBI_CENTER) <= 8) return 'conchal';
  // Coleta fora da cidade: os motoboys da cidade da entrega vao buscar (nao os da cidade mais perto da coleta).
  const pickupOutside = pickupOutsideDestinationCity(ride);
  if (pickupOutside) return pickupOutside;
  // Municipio do endereco achado no mapa ("..., Conchal - SP"): zona rural de Conchal perto de
  // Eng. Coelho continua com os motoboys de Conchal (antes ia para quem estava mais perto).
  const municipio = normalizeText(ride.origemEncontrada || '').match(/(conchal|aguai|engenheiro coelho|araras)\s*-\s*(sp|sao paulo|sudeste)\b/);
  if (municipio) return municipio[1] === 'engenheiro coelho' ? 'engenheiro_coelho' : municipio[1];
  // Saiu de dentro de uma cidade atendida: fica com os motoboys dela.
  const originLocal = servedCityWithin(origin, RIDE_CITY_LOCAL_KM);
  if (originLocal) return originLocal;
  // Saiu de fora (ex.: Limeira) para uma cidade atendida: vai para os motoboys do destino,
  // e nao para a cidade que so por acaso fica mais perto da origem.
  const destinationLocal = servedCityWithin({ lat: Number(ride.destinoLat), lon: Number(ride.destinoLon) }, RIDE_CITY_LOCAL_KM)
    || textRideCity([ride.destino, ride.destinoEncontrado].filter(Boolean).join(' '));
  if (destinationLocal) return destinationLocal;
  if (Number.isFinite(origin.lat) && Number.isFinite(origin.lon) && origin.lat && origin.lon) {
    const nearestCity = Object.entries(RIDE_CITY_CENTERS)
      .map(([city, center]) => ({ city, km: coordinateDistanceKm(origin, center) }))
      .sort((a, b) => a.km - b.km)[0];
    if (nearestCity?.km <= 30) return nearestCity.city;
  }

  if (mentionsAraras(originText)) return 'araras';
  if (originText.includes('engenheiro coelho') || /\beng\.?\s*coelho\b/.test(originText)) return 'engenheiro_coelho';
  if (originText.includes('aguai')) return 'aguai';
  if (originText.includes('conchal')) return 'conchal';

  return canonicalRideCity(requested, 'conchal');
}

// Cidade atendida mais proxima de um ponto (ate 30 km); Estiva Gerbi fica com Conchal.
function cityForPoint(point = {}) {
  if (coordinateDistanceKm(point, ESTIVA_GERBI_CENTER) <= 8) return 'conchal';
  const nearest = Object.entries(RIDE_CITY_CENTERS)
    .map(([city, center]) => ({ city, km: coordinateDistanceKm(point, center) }))
    .sort((a, b) => a.km - b.km)[0];
  return nearest && nearest.km <= 30 ? nearest.city : '';
}

// Entregas antigas nao tinham cidade: vale o ponto de retirada, ou Conchal.
function deliveryOperatingCity(delivery = {}) {
  if (delivery.cidadeOperacao) return canonicalRideCity(delivery.cidadeOperacao, 'conchal');
  return cityForPoint({ lat: Number(delivery.retiradaLat), lon: Number(delivery.retiradaLon) }) || 'conchal';
}

function normalizedPersonName(value) {
  return normalizeText(value).replace(/[^a-z\s]/g, '').replace(/\s+/g, ' ').trim();
}

function validDriverPhoto(value) {
  const photo = String(value || '');
  if (!photo) return '';
  if (!/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(photo)) return '';
  if (photo.length > 220000) return '';
  return photo;
}

function validDriverDocument(value) {
  const photo = String(value || '');
  if (!photo) return '';
  if (!/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(photo)) return '';
  if (photo.length > 550000) return '';
  return photo;
}

function bairroFromAddress(value) {
  const parts = String(value || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length >= 3) return parts[2].slice(0, 80);
  if (parts.length >= 2) return parts[1].replace(/\d+/g, '').trim().slice(0, 80) || 'Nao informado';
  return 'Nao informado';
}

function timestampMs(ts) {
  if (!ts) return 0;
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (typeof ts.seconds === 'number') return ts.seconds * 1000;
  return 0;
}

function dateKeySaoPaulo(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(date);
}

function driverEarningsRef(driverCpf) {
  return db.collection('resumosMotoboy').doc(onlyDigits(driverCpf));
}

// Economia do banco: o Inicio do motoboy pede o resumo de ganhos e os planos a cada 2 min.
// Guarda por 15 min e apaga na hora em que um ganho e registrado ou um plano muda.
const driverSummaryCache = new Map();
const DRIVER_SUMMARY_CACHE_MS = 15 * 60 * 1000;
const driverPlansCache = new Map();
function forgetDriverSummary(driverCpf = '') {
  const cpf = String(driverCpf || '').replace(/\D/g, '');
  if (!cpf) { driverSummaryCache.clear(); return; }
  for (const key of driverSummaryCache.keys()) if (key.startsWith(`${cpf}:`)) driverSummaryCache.delete(key);
}

function driverEarningsDayRef(driverCpf, dayKey) {
  return driverEarningsRef(driverCpf).collection('dias').doc(dayKey);
}

function driverEarningEventRef(driverCpf, kind, serviceId) {
  const safeKind = kind === 'entrega' ? 'entrega' : kind === 'carro' ? 'carro' : 'corrida';
  const safeId = String(serviceId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 120);
  return driverEarningsRef(driverCpf).collection('historico').doc(`${safeKind}_${safeId}`);
}

// Forma de pagamento do servico para o extrato do motoboy (mesma regra do painel do dono).
// dinheiro = ficou no bolso dele; pix/cartao = pago pelo app (conta dele no Mercado Pago ou
// repasse da MotoJa); '' = ainda nao confirmado quando a corrida terminou.
function earningPaymentForm(job = {}) {
  const p = job.pagamento && typeof job.pagamento === 'object' ? job.pagamento : {};
  if (job.pagoEmDinheiro || p.metodo === 'dinheiro' || p.forma === 'dinheiro') return 'dinheiro';
  if (p.presencialManual?.codigo) return 'cartao';
  if (p.status !== 'approved') return '';
  if (p.forma === 'pix') return 'pix';
  if (/^cartao/.test(String(p.forma || '')) || p.metodo === 'cartao_app') return 'cartao';
  return 'app';
}

function earningPaymentFields(kind, job = {}) {
  if (kind === 'entrega') return { forma: 'empresa', recebedor: '' };
  const forma = earningPaymentForm(job);
  const recebedor = forma === 'dinheiro' || !forma ? '' : job.pagamento?.receiver === 'motoja_owner' ? 'motoja' : 'mercadopago';
  return { forma, recebedor };
}

function driverEarningEvent(kind, serviceId, job = {}, finishedAtMs = Date.now()) {
  const isDelivery = kind === 'entrega';
  const isCar = kind === 'carro';
  const split = isDelivery
    ? deliverySplit(job)
    : isCar
      ? carRideSplit(job.valor)
      : rideSplitAmounts(job.pagamento?.total || job.valor, job.km, timestampMs(job.criadaEm));
  const driverAmount = money(job.ganhoMotoboy ?? job.valorMotoboy ?? split.driverAmount);
  return {
    serviceId: String(serviceId || '').slice(0, 120),
    tipo: isDelivery ? 'entrega' : 'corrida',
    modalidade: isCar ? 'carro' : isDelivery ? 'entrega' : 'moto',
    titulo: cleanText(isDelivery ? (job.empresa || 'Empresa') : isCar ? (job.passageiroNome || 'Passageiro') : (job.nome || 'Cliente'), 100),
    origem: cleanText(isDelivery ? job.retirada : job.origem, 180),
    destino: cleanText(isDelivery ? job.entrega : job.destino, 180),
    quantidadeEntregas: isDelivery ? deliveryReportQuantity(job) : 0,
    entregaNaNota: isDelivery && job.entregaNaNota === true,
    ganhoCentavos: Math.max(0, Math.round(driverAmount * 100)),
    quilometrosMetros: Math.max(0, Math.round(Number(job.km || 0) * 1000)),
    finalizadaEmMs: Number(finishedAtMs || Date.now()),
    dia: dateKeySaoPaulo(new Date(Number(finishedAtMs || Date.now()))),
    ...earningPaymentFields(isDelivery ? 'entrega' : 'corrida', job),
    valorCobradoCentavos: isDelivery ? 0 : Math.max(0, Math.round(money(job.pagamento?.total || job.valor) * 100))
  };
}

// Pagamento confirmado depois de a corrida terminar: marca a forma no extrato do motoboy.
// update() (nunca set): se o ganho ainda nao foi registrado, nao cria um registro pela metade.
function markEarningPayment(rideId, driverCpf, ride = {}) {
  const cpf = onlyDigits(driverCpf);
  if (cpf.length !== 11 || !rideId) return Promise.resolve(false);
  const campos = earningPaymentFields('corrida', ride);
  if (!campos.forma) return Promise.resolve(false);
  return driverEarningEventRef(cpf, 'corrida', rideId).update(campos).then(() => true).catch(() => false);
}

function manualDeliveryPerformedAtMs(delivery = {}) {
  return timestampMs(delivery.retiradaConfirmadaEm)
    || timestampMs(delivery.aceitaEm)
    || timestampMs(delivery.criadaEm)
    || timestampMs(delivery.finalizadaEm)
    || Date.now();
}

function driverEarningDayIncrements(event, direction = 1) {
  return {
    ganhoCentavos: admin.firestore.FieldValue.increment(direction * Number(event.ganhoCentavos || 0)),
    servicos: admin.firestore.FieldValue.increment(direction),
    corridas: admin.firestore.FieldValue.increment(direction * (event.tipo === 'corrida' ? 1 : 0)),
    entregas: admin.firestore.FieldValue.increment(direction * (event.tipo === 'entrega' ? Math.max(0, Number(event.quantidadeEntregas ?? 1)) : 0)),
    quilometrosMetros: admin.firestore.FieldValue.increment(direction * Number(event.quilometrosMetros || 0)),
    atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
  };
}

async function recordDriverEarning(tx, driverCpf, event) {
  forgetDriverSummary(driverCpf);
  const cpf = onlyDigits(driverCpf);
  if (cpf.length !== 11 || !event?.serviceId || !event?.ganhoCentavos) return false;
  const eventRef = driverEarningEventRef(cpf, event.tipo, event.serviceId);
  const eventSnap = await tx.get(eventRef);
  if (eventSnap.exists) return false;
  const increments = {
    ganhoCentavos: admin.firestore.FieldValue.increment(event.ganhoCentavos),
    servicos: admin.firestore.FieldValue.increment(1),
    corridas: admin.firestore.FieldValue.increment(event.tipo === 'corrida' ? 1 : 0),
    entregas: admin.firestore.FieldValue.increment(event.tipo === 'entrega' ? Math.max(0, Number(event.quantidadeEntregas ?? 1)) : 0),
    quilometrosMetros: admin.firestore.FieldValue.increment(event.quilometrosMetros),
    atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
  };
  tx.set(eventRef, {
    ...event,
    criadaEm: admin.firestore.FieldValue.serverTimestamp()
  });
  tx.set(driverEarningsRef(cpf), increments, { merge: true });
  tx.set(driverEarningsDayRef(cpf, event.dia), { ...increments, dia: event.dia }, { merge: true });
  return true;
}

function addDriverEarningToSummary(summary, event) {
  summary.ganhoCentavos += event.ganhoCentavos;
  summary.servicos += 1;
  summary.corridas += event.tipo === 'corrida' ? 1 : 0;
  summary.entregas += event.tipo === 'entrega' ? Math.max(0, Number(event.quantidadeEntregas ?? 1)) : 0;
  summary.quilometrosMetros += event.quilometrosMetros;
}

function mergeDriverEarningsSummary(summary, data = {}) {
  summary.ganhoCentavos += Math.max(0, Number(data.ganhoCentavos || 0));
  summary.servicos += Math.max(0, Number(data.servicos || 0));
  summary.corridas += Math.max(0, Number(data.corridas || 0));
  summary.entregas += Math.max(0, Number(data.entregas || 0));
  summary.quilometrosMetros += Math.max(0, Number(data.quilometrosMetros || 0));
}

function emptyDriverEarnings() {
  return { ganhoCentavos: 0, servicos: 0, corridas: 0, entregas: 0, quilometrosMetros: 0 };
}

function publicDriverEarnings(data = {}) {
  const ganhoCentavos = Math.max(0, Number(data.ganhoCentavos || 0));
  const servicos = Math.max(0, Number(data.servicos || 0));
  return {
    ganho: money(ganhoCentavos / 100),
    servicos,
    corridas: Math.max(0, Number(data.corridas || 0)),
    entregas: Math.max(0, Number(data.entregas || 0)),
    quilometros: Math.round(Math.max(0, Number(data.quilometrosMetros || 0)) / 10) / 100,
    mediaPorServico: servicos ? money(ganhoCentavos / 100 / servicos) : 0
  };
}

async function rebuildDriverEarnings(driverCpf) {
  const cpf = onlyDigits(driverCpf);
  const totalRef = driverEarningsRef(cpf);
  const totalSnap = await totalRef.get();
  if (Number(totalSnap.data()?.versaoHistorico || 0) >= 2) return;

  const [ridesSnap, deliveriesSnap, carRidesSnap] = await Promise.all([
    db.collection('corridas').where('motoboyCpf', '==', cpf).where('status', '==', 'finalizada').limit(500).get(),
    db.collection('entregas').where('motoboyCpf', '==', cpf).where('status', '==', 'finalizada').limit(500).get(),
    db.collection('corridasCarro').where('motoristaCpf', '==', cpf).where('status', '==', 'finalizada').limit(500).get()
  ]);
  const events = [];
  ridesSnap.docs.forEach((docSnap) => {
    const job = docSnap.data() || {};
    if (job.status === 'finalizada') events.push(driverEarningEvent('corrida', docSnap.id, job, timestampMs(job.finalizadaEm) || Date.now()));
  });
  deliveriesSnap.docs.forEach((docSnap) => {
    const job = docSnap.data() || {};
    if (job.status === 'finalizada') {
      const finishedAtMs = job.finalizadaPeloDonoEm
        ? manualDeliveryPerformedAtMs(job)
        : timestampMs(job.finalizadaEm) || Date.now();
      events.push(driverEarningEvent('entrega', docSnap.id, job, finishedAtMs));
    }
  });
  carRidesSnap.docs.forEach((docSnap) => {
    const job = docSnap.data() || {};
    if (job.status === 'finalizada') {
      const finishedAtMs = job.finalizadaPeloDonoEm
        ? timestampMs(job.iniciadaEm) || timestampMs(job.aceitaEm) || timestampMs(job.criadaEm) || Date.now()
        : timestampMs(job.finalizadaEm) || Date.now();
      events.push(driverEarningEvent('carro', docSnap.id, job, finishedAtMs));
    }
  });

  const total = emptyDriverEarnings();
  const days = new Map();
  events.forEach((event) => {
    addDriverEarningToSummary(total, event);
    if (!days.has(event.dia)) days.set(event.dia, emptyDriverEarnings());
    addDriverEarningToSummary(days.get(event.dia), event);
  });

  const writes = [
    ...events.map((event) => ({ ref: driverEarningEventRef(cpf, event.tipo, event.serviceId), data: event })),
    ...Array.from(days.entries()).map(([dia, data]) => ({ ref: driverEarningsDayRef(cpf, dia), data: { ...data, dia } }))
  ];
  for (let index = 0; index < writes.length; index += 400) {
    const batch = db.batch();
    writes.slice(index, index + 400).forEach((write) => batch.set(write.ref, write.data, { merge: true }));
    await batch.commit();
  }
  await totalRef.set({
    ...total,
    versaoHistorico: 2,
    historicoImportadoEm: admin.firestore.FieldValue.serverTimestamp(),
    atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true });
}


// Upgrade only legacy quick batches once per driver/process. No full historical rebuild.
async function repairQuickDeliveryEarnings(cpf) {
  // Economia do banco: o reparo antigo roda uma vez por motoboy (antes rodava a cada reinicio do servidor).
  const feito = await driverEarningsRef(cpf).get();
  if (feito.data()?.reparoLoteV1) return;
  const snapshot = await db.collection('entregas').where('motoboyCpf', '==', cpf).where('entregaNaNota', '==', true).limit(100).get();
  for (const docSnap of snapshot.docs) {
    const job = docSnap.data() || {};
    if (job.status !== 'finalizada' || deliveryReportQuantity(job) <= 1) continue;
    await db.runTransaction(async (tx) => {
      const eventRef = driverEarningEventRef(cpf, 'entrega', docSnap.id);
      const eventSnap = await tx.get(eventRef);
      if (!eventSnap.exists) return;
      const event = eventSnap.data() || {};
      const count = deliveryReportQuantity(job);
      const delta = count - Number(event.quantidadeEntregas ?? 1);
      if (delta <= 0) return;
      const increment = { entregas: admin.firestore.FieldValue.increment(delta), atualizadaEm: admin.firestore.FieldValue.serverTimestamp() };
      tx.set(eventRef, { quantidadeEntregas: count, entregaNaNota: true }, { merge: true });
      tx.set(driverEarningsRef(cpf), increment, { merge: true });
      tx.set(driverEarningsDayRef(cpf, event.dia), increment, { merge: true });
    });
  }
  await driverEarningsRef(cpf).set({ reparoLoteV1: true }, { merge: true });
}

async function initializeDriverEarnings(driverCpf) {
  const cpf = onlyDigits(driverCpf);
  if (driverEarningsInitializations.has(cpf)) return driverEarningsInitializations.get(cpf);
  const task = rebuildDriverEarnings(cpf).then(() => repairQuickDeliveryEarnings(cpf).catch(() => {
    console.error('Legacy quick-delivery count repair deferred; existing earnings remain available.');
  })).catch((error) => {
    driverEarningsInitializations.delete(cpf);
    throw error;
  });
  driverEarningsInitializations.set(cpf, task);
  return task;
}

const MANUAL_DELIVERY_DATE_MIGRATION_ID = 'manual_delivery_operational_date_v1';
let manualDeliveryDateMigrationStatus = { status: 'pending' };

async function repairManualDeliveryEarningDate(deliverySnap) {
  const delivery = deliverySnap.data() || {};
  const driverCpf = onlyDigits(delivery.motoboyCpf);
  const performedAtMs = manualDeliveryPerformedAtMs(delivery);
  const performedAt = admin.firestore.Timestamp.fromMillis(performedAtMs);
  const expectedDay = dateKeySaoPaulo(new Date(performedAtMs));
  let movedDay = false;

  await db.runTransaction(async (tx) => {
    const eventRef = driverCpf.length === 11
      ? driverEarningEventRef(driverCpf, 'entrega', deliverySnap.id)
      : null;
    const eventSnap = eventRef ? await tx.get(eventRef) : null;

    tx.set(deliverySnap.ref, {
      finalizadaEm: performedAt,
      realizadaEm: performedAt,
      dataOperacionalCorrigidaEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    if (!eventSnap?.exists) return;

    const event = eventSnap.data() || {};
    const eventFinishedAtMs = Number(event.finalizadaEmMs || performedAtMs);
    const previousDay = String(event.dia || dateKeySaoPaulo(new Date(eventFinishedAtMs)));
    if (previousDay !== expectedDay) {
      tx.set(driverEarningsDayRef(driverCpf, previousDay), driverEarningDayIncrements(event, -1), { merge: true });
      tx.set(driverEarningsDayRef(driverCpf, expectedDay), {
        ...driverEarningDayIncrements(event, 1),
        dia: expectedDay
      }, { merge: true });
      movedDay = true;
    }

    tx.set(eventRef, {
      dia: expectedDay,
      finalizadaEmMs: performedAtMs,
      dataOperacionalCorrigidaEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
  });

  return { movedDay };
}

async function migrateManualDeliveryEarningDates() {
  const migrationRef = db.collection('migrations').doc(MANUAL_DELIVERY_DATE_MIGRATION_ID);
  const migrationSnap = await migrationRef.get();
  if (migrationSnap.data()?.completed) return { skipped: true };

  let lastDocument = null;
  let scanned = 0;
  let moved = 0;
  do {
    let query = db.collection('entregas')
      .where('finalizadaPeloDonoEm', '>', admin.firestore.Timestamp.fromMillis(0))
      .orderBy('finalizadaPeloDonoEm')
      .limit(100);
    if (lastDocument) query = query.startAfter(lastDocument);
    const snapshot = await query.get();
    if (snapshot.empty) break;

    for (const deliverySnap of snapshot.docs) {
      const result = await repairManualDeliveryEarningDate(deliverySnap);
      scanned += 1;
      if (result.movedDay) moved += 1;
    }
    lastDocument = snapshot.docs[snapshot.docs.length - 1];
    if (snapshot.size < 100) break;
  } while (lastDocument);

  await migrationRef.set({
    completed: true,
    scanned,
    moved,
    completedAt: admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true });
  return { skipped: false, scanned, moved };
}

function externalOrderMs(value) {
  if (!value) return 0;
  if (typeof value.toMillis === 'function') return value.toMillis();
  if (typeof value.seconds === 'number') return value.seconds * 1000;
  if (typeof value === 'number') return value > 100000000000 ? value : value * 1000;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

function externalOrderDocId(provider, externalId) {
  const source = String(provider || 'api').replace(/[^a-z0-9_-]/gi, '').slice(0, 30) || 'api';
  const id = String(externalId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
  return `${source}_${id}`;
}

function serializeFirestore(value) {
  if (!value) return value;
  if (typeof value.toDate === 'function') {
    return { seconds: Math.floor(value.toDate().getTime() / 1000) };
  }
  if (Array.isArray(value)) return value.map(serializeFirestore);
  if (typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, serializeFirestore(item)]));
  }
  return value;
}

// O painel do dono nao precisa de nenhuma credencial: tokens do Mercado Pago dos motoboys,
// hashes de senha/sessao, dados criptografados e o id do aparelho do cliente (que abre o
// acompanhamento da corrida) saem da resposta. Se a senha do dono vazar, nada disso vaza junto.
const OWNER_HIDDEN_KEY = /(token|tokens|hash|hashes|salt|secret|password|encrypted|criptografad[ao])$/i;
const OWNER_HIDDEN_EXACT = new Set(['clienteDeviceId', 'deviceId']);
function withoutSecrets(value, depth = 0) {
  if (Array.isArray(value)) return value.map((item) => withoutSecrets(item, depth + 1));
  if (!value || typeof value !== 'object' || depth > 10) return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (OWNER_HIDDEN_EXACT.has(key) || OWNER_HIDDEN_KEY.test(key)) continue;
    out[key] = withoutSecrets(item, depth + 1);
  }
  return out;
}

// ---------- Painel do dono: economia do banco ----------
// Antes, cada abertura do painel ou acao do dono relia ate ~6.500 documentos (e o guardado era
// apagado a cada acao). Agora cada colecao e lida uma vez e depois so busca o que mudou
// (campo "atualizado em") e os documentos que o dono acabou de alterar. Listas pequenas
// (empresas, motoboys...) sao relidas inteiras de tempos em tempos, porque sao poucas.
const adminCollectionCache = new Map();
const adminRefetch = new Map();
const adminSortKey = (item) => timestampMs(item.finalizadaEm || item.aceitaEm || item.criadaEm || item.ultimoAcesso) || Number(item.criadoEmMs || 0);
function markAdminRefetch(name, id) {
  if (!name || !id) return;
  if (!adminRefetch.has(name)) adminRefetch.set(name, new Set());
  adminRefetch.get(name).add(String(id).slice(0, 120));
}
async function adminCollection(name, { limit = 500, orderField = '', updatedField = '', numeric = false, fullReloadMs = 3 * 60 * 60 * 1000, force = false } = {}) {
  const now = Date.now();
  let cache = adminCollectionCache.get(name);
  const serialize = (doc) => serializeFirestore({ id: doc.id, ...doc.data() });
  if (!cache || force || now - cache.loadedAt > fullReloadMs) {
    let query = db.collection(name);
    if (orderField) query = query.orderBy(orderField, 'desc');
    const snapshot = await query.limit(limit).get();
    cache = { docs: new Map(snapshot.docs.map((doc) => [doc.id, serialize(doc)])), loadedAt: now, syncedAt: now - 15000, deltaAt: now };
    adminCollectionCache.set(name, cache);
    adminRefetch.delete(name);
  } else {
    if (updatedField && now - cache.deltaAt >= 15000) {
      const since = cache.syncedAt;
      cache.deltaAt = now;
      const value = numeric ? since : admin.firestore.Timestamp.fromMillis(since);
      try {
        const changed = await db.collection(name).where(updatedField, '>', value).limit(300).get();
        changed.docs.forEach((doc) => cache.docs.set(doc.id, serialize(doc)));
        cache.syncedAt = now - 15000;
      } catch (error) {
        // Sem a busca do que mudou: na proxima carga le a colecao inteira de novo.
        console.error('admin delta failed', name, error?.message);
        cache.loadedAt = 0;
      }
    }
    const ids = adminRefetch.get(name);
    if (ids?.size) {
      adminRefetch.delete(name);
      const snaps = await Promise.all([...ids].slice(0, 40).map((id) => db.collection(name).doc(id).get()));
      snaps.forEach((snap) => { if (snap.exists) cache.docs.set(snap.id, serialize(snap)); else cache.docs.delete(snap.id); });
    }
  }
  const list = [...cache.docs.values()].sort((a, b) => adminSortKey(b) - adminSortKey(a));
  if (list.length > limit * 1.3) {
    cache.docs = new Map(list.slice(0, limit).map((item) => [item.id, item]));
    return list.slice(0, limit);
  }
  return list;
}
// Consultas pequenas do painel (contagens, planos, indicacoes): guardadas por 15 min.
const adminSmallCache = new Map();
async function adminCached(key, ttlMs, load) {
  const saved = adminSmallCache.get(key);
  if (saved && Date.now() - saved.at < ttlMs) return saved.value;
  const value = await load();
  adminSmallCache.set(key, { at: Date.now(), value });
  return value;
}

async function collectionState(name, limit = 500, orderField = '') {
  let query = db.collection(name);
  if (orderField) query = query.orderBy(orderField, 'desc');
  const snapshot = await query.limit(limit).get();
  return snapshot.docs
    .map((docSnap) => serializeFirestore({ id: docSnap.id, ...docSnap.data() }))
    .sort((a, b) => timestampMs(b.finalizadaEm || b.aceitaEm || b.criadaEm || b.ultimoAcesso) - timestampMs(a.finalizadaEm || a.aceitaEm || a.criadaEm || a.ultimoAcesso));
}

function publicPendingJob(job = {}) {
  const copy = { ...job };
  delete copy.clienteDeviceId;
  delete copy.codigoEntrega;
  delete copy.tentativasCodigoEntrega;
  delete copy.codigoChegada;
  delete copy.tentativasCodigoChegada;
  delete copy.telefoneCliente;
  delete copy.telefoneEmpresa;
  delete copy.telefoneContato;
  delete copy.telefoneRecebedor;
  if (Array.isArray(copy.pontosExtras)) {
    copy.pontosExtras = copy.pontosExtras.map((point) => {
      const publicPoint = { ...point };
      delete publicPoint.telefoneRecebedor;
      return publicPoint;
    });
  }
  delete copy.motoboyCpf;
  delete copy.motoboyCnh;
  delete copy.motoboyTelefone;
  return copy;
}

function sortJobs(items = []) {
  return items.sort((a, b) => {
    const activeA = a.status === 'pendente' || a.status === 'aceita' ? 1 : 0;
    const activeB = b.status === 'pendente' || b.status === 'aceita' ? 1 : 0;
    if (activeA !== activeB) return activeB - activeA;
    return timestampMs(b.finalizadaEm || b.aceitaEm || b.criadaEm) - timestampMs(a.finalizadaEm || a.aceitaEm || a.criadaEm);
  });
}

function assertAdmin(req, res, next) {
  const key = process.env.ADMIN_API_KEY;
  if (!key || req.header('x-admin-key') !== key) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  return next();
}

function ownerPasswordValue() {
  return process.env.OWNER_PASSWORD || process.env.ADMIN_PANEL_PASSWORD || '';
}

function driverPasswordValues() {
  const configured = String(process.env.DRIVER_PASSWORD || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return configured.length ? Array.from(new Set(configured)) : ['moto123'];
}

function privateDriverJob(job = {}) {
  const copy = { ...job };
  delete copy.clienteDeviceId;
  // Mototaxi: o motoboy fala com o cliente pelo chat do app, sem o WhatsApp pessoal dele.
  delete copy.telefoneCliente;
  delete copy.codigoEntrega;
  delete copy.tentativasCodigoEntrega;
  delete copy.codigoChegada;
  delete copy.tentativasCodigoChegada;
  // A foto do proprio motoboy ja fica salva no perfil. Repeti-la em cada
  // corrida ou entrega torna a listagem muito pesada em conexoes moveis.
  delete copy.motoboyFoto;
  delete copy.motoboyCnh;
  delete copy.crlvFoto;
  // Como na 99: o motoboy ve a media e os comentarios, mas nao qual corrida deu cada nota.
  delete copy.avaliacao;
  return copy;
}

function supportAlertVersion(job = {}) {
  return timestampMs(job.criadaEm) || timestampMs(job.renovadaEm) || timestampMs(job.atualizadaEm);
}

function supportOperation(kind, id, job = {}) {
  const isDelivery = kind === 'entrega';
  const isCar = kind === 'carro';
  const alertVersion = supportAlertVersion(job);
  const receiverPhone = isDelivery ? onlyDigits(job.telefoneRecebedor).slice(0, 11) : '';
  const extraStops = Array.isArray(job.pontosExtras)
    ? job.pontosExtras.slice(0, 8).map((point) => ({
      ordem: Number(point.ordem || 0),
      endereco: cleanText(point.digitado || point.encontrado, 180),
      recebedor: cleanText(point.recebedor, 100),
      telefone: onlyDigits(point.telefoneRecebedor).slice(0, 11)
    }))
    : [];
  const criadaEmMs = timestampMs(job.criadaEm) || timestampMs(job.aceitaEm) || Date.now();
  const aceitaEmMs = timestampMs(job.aceitaEm) || 0;
  const isStale = (Date.now() - criadaEmMs) > (2 * 60 * 60 * 1000);
  const loc = isCar ? job.motoristaLocalizacao : job.motoboyLocalizacao;
  const latitude = typeof loc?.latitude === 'number' ? loc.latitude : null;
  const longitude = typeof loc?.longitude === 'number' ? loc.longitude : null;
  const localizacaoAtualizadaEmMs = timestampMs(job.localizacaoAtualizadaEm) || 0;

  return {
    id,
    tipo: isDelivery ? 'entrega' : isCar ? 'carro' : 'corrida',
    status: cleanText(job.status, 30),
    titulo: cleanText(isDelivery ? job.empresa : isCar ? job.passageiroNome : job.nome, 100) || (isDelivery ? 'Empresa' : 'Cliente'),
    responsavel: cleanText(isDelivery ? job.responsavel : isCar ? job.passageiroNome : job.nome, 100),
    telefonePrincipal: onlyDigits(isDelivery ? (job.telefoneContato || job.telefoneEmpresa) : isCar ? job.passageiroTelefone : job.telefoneCliente).slice(0, 11),
    recebedor: cleanText(job.recebedor, 100),
    telefoneRecebedor: receiverPhone,
    origem: cleanText(isDelivery ? job.retirada : job.origem, 180),
    destino: cleanText(isDelivery ? job.entrega : job.destino, 180),
    tipoEntrega: isDelivery ? cleanText(job.tipoEntrega, 100) : '',
    paradas: isDelivery ? Math.max(1, Number(job.paradas || 1)) : 1,
    pontosExtras: extraStops,
    motoboy: cleanText(isCar ? job.motorista : job.motoboy, 100),
    motoboyCpf: onlyDigits(isCar ? job.motoristaCpf : job.motoboyCpf),
    telefoneMotoboy: onlyDigits(isCar ? job.motoristaTelefone : job.motoboyTelefone).slice(0, 11),
    valor: money(job.pagamento?.total || job.valor || job.saldoReservado || 0),
    latitude,
    longitude,
    mapsUrl: (latitude && longitude) ? `https://www.google.com/maps?q=${latitude},${longitude}` : null,
    localizacaoAtualizadaEmMs,
    criadaEm: serializeFirestore(job.criadaEm),
    criadaEmMs,
    aceitaEm: serializeFirestore(job.aceitaEm),
    aceitaEmMs,
    retiradaEm: serializeFirestore(job.retiradaConfirmadaEm),
    alertVersion,
    isStale,
    alertaAssumido: Number(job.suporteAlertaVersao || 0) === alertVersion,
    alertaAssumidoPor: cleanText(job.suporteAssumidoPor, 100),
    alertaAssumidoEm: serializeFirestore(job.suporteAssumidoEm)
  };
}

function isValidDriverPassword(password) {
  const typed = String(password || '');
  return driverPasswordValues().some((allowed) => safeEqual(typed, allowed));
}

// Senha do dono errada: 10 tentativas por IP em 15 minutos, em qualquer rota do dono
// (nao so no login), para ninguem ficar chutando a senha pelo cabecalho.
const OWNER_FAIL_WINDOW_MS = 15 * 60 * 1000;
const OWNER_FAIL_MAX = 10;
const ownerAuthFailures = new Map();

function ownerAuthBlocked(ip) {
  const entry = ownerAuthFailures.get(ip);
  if (!entry) return false;
  if (Date.now() - entry.desdeMs > OWNER_FAIL_WINDOW_MS) {
    ownerAuthFailures.delete(ip);
    return false;
  }
  return entry.erros >= OWNER_FAIL_MAX;
}

function ownerAuthFailed(ip) {
  const entry = ownerAuthFailures.get(ip);
  if (!entry || Date.now() - entry.desdeMs > OWNER_FAIL_WINDOW_MS) ownerAuthFailures.set(ip, { erros: 1, desdeMs: Date.now() });
  else entry.erros += 1;
  if (ownerAuthFailures.size > 5000) ownerAuthFailures.delete(ownerAuthFailures.keys().next().value);
}

function checkOwnerPassword(req, password) {
  const ownerPassword = ownerPasswordValue();
  const ip = String(req.ip || 'sem-ip');
  if (!ownerPassword) return { status: 503, body: { error: 'owner_password_not_configured' } };
  if (ownerAuthBlocked(ip)) {
    return { status: 429, body: { error: 'muitas_tentativas_login', message: 'Muitas tentativas. Aguarde 15 minutos antes de tentar novamente.' } };
  }
  if (!safeEqual(password, ownerPassword)) {
    ownerAuthFailed(ip);
    return { status: 401, body: { error: 'senha_incorreta' } };
  }
  ownerAuthFailures.delete(ip);
  return null;
}

function assertOwner(req, res, next) {
  const password = String(req.header('x-owner-password') || req.body?.password || '');
  const failure = checkOwnerPassword(req, password);
  if (failure) return res.status(failure.status).json(failure.body);
  return next();
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function hashSecret(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function createCarQuoteToken(payload = {}) {
  const key = process.env.DATA_ENCRYPTION_KEY || ownerPasswordValue();
  if (!key) throw new Error('DATA_ENCRYPTION_KEY nao configurada para assinar tarifas do CarroJa.');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', String(key)).update(body).digest('base64url');
  return `${body}.${signature}`;
}

function verifyCarQuoteToken(token) {
  const key = process.env.DATA_ENCRYPTION_KEY || ownerPasswordValue();
  const [body, signature] = String(token || '').split('.');
  if (!key || !body || !signature) return null;
  const expected = crypto.createHmac('sha256', String(key)).update(body).digest('base64url');
  if (!safeEqual(signature, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload || Number(payload.expiresAtMs || 0) < Date.now()) return null;
    return payload;
  } catch (_error) {
    return null;
  }
}

// Keep the existing IV.tag.ciphertext format so stored records remain compatible.
function encryptionKeySources() {
  const current = process.env.DATA_ENCRYPTION_KEY || ownerPasswordValue();
  if (!current) return [];
  let previous = [];
  try {
    const configured = JSON.parse(process.env.DATA_ENCRYPTION_PREVIOUS_KEYS || '[]');
    if (Array.isArray(configured)) previous = configured.filter((key) => typeof key === 'string' && key.length > 0).slice(0, 5);
  } catch (_) {
    // A malformed optional setting must not interrupt reads with the current key.
  }
  return [...new Set([String(current), ...previous])];
}

function encryptSecret(value) {
  const keySource = process.env.DATA_ENCRYPTION_KEY || ownerPasswordValue();
  if (!keySource || !value) return '';
  const key = crypto.createHash('sha256').update(String(keySource)).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}.${tag.toString('base64')}.${encrypted.toString('base64')}`;
}

function decryptSecret(value) {
  const sources = encryptionKeySources();
  if (!sources.length || !value) return '';
  const parts = String(value).split('.');
  if (parts.length !== 3) throw new Error('Dado criptografado invalido.');
  const [ivText, tagText, encryptedText] = parts;
  if (!ivText || !tagText || !encryptedText) return '';
  const decode = (text) => {
    const bytes = Buffer.from(text, 'base64');
    if (bytes.toString('base64') !== text) throw new Error('Dado criptografado invalido.');
    return bytes;
  };
  const iv = decode(ivText), tag = decode(tagText), encrypted = decode(encryptedText);
  if (iv.length !== 12 || tag.length !== 16) throw new Error('Dado criptografado invalido.');
  for (const source of sources) {
    try {
      const key = crypto.createHash('sha256').update(source).digest();
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
      decipher.setAuthTag(tag);
      // Release plaintext only after final() verifies the complete authentication tag.
      return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
    } catch (_) {
      // Try configured historical keys, never return unauthenticated plaintext.
    }
  }
  throw new Error('Nao foi possivel autenticar o dado criptografado.');
}

function passwordHash(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.pbkdf2Sync(String(password || ''), salt, 120000, 32, 'sha256').toString('hex');
  return { salt, hash };
}

function verifyPassword(password, saved = {}) {
  const salt = saved?.passwordSalt || saved?.salt;
  const hash = saved?.passwordHash || saved?.hash;
  if (!salt || !hash) return false;
  const typed = passwordHash(password, salt).hash;
  return safeEqual(typed, hash);
}

function supportPasswordHash(password, salt = crypto.randomBytes(16).toString('hex'), iterations = 600000) {
  const hash = crypto.pbkdf2Sync(String(password || ''), salt, iterations, 32, 'sha256').toString('hex');
  return { salt, hash, iterations };
}

function verifySupportPassword(password, saved = {}) {
  const salt = saved?.passwordSalt;
  const hash = saved?.passwordHash;
  const iterations = Math.min(1000000, Math.max(120000, Number(saved?.passwordIterations || 600000)));
  if (!salt || !hash) return false;
  return safeEqual(supportPasswordHash(password, salt, iterations).hash, hash);
}

function validSupportPassword(password) {
  const value = String(password || '');
  return value.length >= 10
    && value.length <= 128
    && /[a-z]/.test(value)
    && /[A-Z]/.test(value)
    && /\d/.test(value);
}

function decryptSecretSafe(value) {
  try {
    return decryptSecret(value);
  } catch {
    return '';
  }
}

function supportAccountStatus(data = {}) {
  return ['aguardando_aprovacao', 'aprovada', 'bloqueada'].includes(data.status)
    ? data.status
    : 'aguardando_aprovacao';
}

function publicSupportAccount(data = {}, id = '', ownerView = false) {
  const account = {
    id,
    nome: cleanText(data.nome, 100),
    telefone: onlyDigits(data.telefone).slice(0, 11),
    cpfFinal: onlyDigits(data.cpfFinal).slice(-4),
    foto: decryptSecretSafe(data.fotoEncrypted),
    status: supportAccountStatus(data),
    motivoBloqueio: cleanText(data.motivoBloqueio, 250),
    cadastradaEm: serializeFirestore(data.cadastradaEm),
    aprovadaEm: serializeFirestore(data.aprovadaEm),
    bloqueadaEm: serializeFirestore(data.bloqueadaEm),
    ultimoLoginEm: serializeFirestore(data.ultimoLoginEm)
  };
  if (ownerView) {
    account.cpf = onlyDigits(decryptSecretSafe(data.cpfEncrypted));
    account.dataNascimento = decryptSecretSafe(data.dataNascimentoEncrypted);
  }
  return account;
}

async function issueSupportSession(ref) {
  const token = `support.v1.${ref.id}.${crypto.randomBytes(32).toString('hex')}`;
  const tokenHash = hashSecret(token);
  const now = Date.now();
  await db.runTransaction(async (tx) => {
    const snapshot = await tx.get(ref);
    const saved = snapshot.data()?.supportSessions;
    const sessions = saved && typeof saved === 'object' ? saved : {};
    const active = Object.entries(sessions)
      .filter(([, session]) => Number(session?.expiresAtMs || 0) > now)
      .sort((a, b) => Number(b[1]?.issuedAtMs || 0) - Number(a[1]?.issuedAtMs || 0))
      .slice(0, 2);
    const nextSessions = Object.fromEntries(active);
    nextSessions[tokenHash] = { issuedAtMs: now, expiresAtMs: now + SUPPORT_SESSION_MS };
    tx.set(ref, {
      supportSessions: nextSessions,
      ultimoLoginEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
  });
  return token;
}

// O painel do suporte confere a cada 90 s: a conta fica guardada ate o servidor grava-la (aprovar,
// bloquear, sair) ou por 10 min.
const supportAccountCache = new Map();
async function findSupportSession(token) {
  const value = String(token || '').trim();
  const parts = value.split('.');
  if (parts.length !== 4 || parts[0] !== 'support' || parts[1] !== 'v1' || !/^[a-f0-9]{64}$/.test(parts[2])) return null;
  const saved = supportAccountCache.get(parts[2]);
  const fresh = saved && Date.now() - saved.at < 10 * 60 * 1000 && savedAfterLastWrite(supportWrittenAt, parts[2], saved.at);
  const accountSnap = fresh ? saved.snap : await db.collection('contasSuporte').doc(parts[2]).get();
  if (!fresh) {
    supportAccountCache.set(parts[2], { at: Date.now(), snap: accountSnap });
    if (supportAccountCache.size > 200) supportAccountCache.delete(supportAccountCache.keys().next().value);
  }
  if (!accountSnap.exists) return null;
  const account = accountSnap.data() || {};
  const tokenHash = hashSecret(value);
  const session = account.supportSessions?.[tokenHash];
  if (!session || Number(session.expiresAtMs || 0) <= Date.now()) return null;
  return { accountSnap, account, accountId: accountSnap.id, sessionHash: tokenHash };
}

async function assertSupport(req, res, next) {
  try {
    const header = String(req.header('authorization') || '');
    const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    const session = await findSupportSession(token);
    if (!session) return res.status(401).json({ error: 'sessao_suporte_invalida', message: 'Entre novamente no Painel de Suporte.' });
    const status = supportAccountStatus(session.account);
    if (status !== 'aprovada') {
      return res.status(403).json({
        error: status === 'bloqueada' ? 'conta_suporte_bloqueada' : 'conta_suporte_aguardando_aprovacao',
        message: status === 'bloqueada' ? 'Sua conta foi bloqueada pelo administrador.' : 'Sua conta ainda aguarda aprovação.'
      });
    }
    req.supportAccountSnap = session.accountSnap;
    req.supportAccount = session.account;
    req.supportAccountId = session.accountId;
    req.supportSessionHash = session.sessionHash;
    return next();
  } catch (error) {
    return next(error);
  }
}

async function writeSupportAudit(accountId, action, details = {}) {
  const safeDetails = {};
  Object.entries(details).slice(0, 12).forEach(([key, value]) => {
    if (['string', 'number', 'boolean'].includes(typeof value)) safeDetails[cleanText(key, 40)] = typeof value === 'string' ? cleanText(value, 180) : value;
  });
  await db.collection('auditoriaSuporte').add({
    accountId: cleanText(accountId, 80),
    action: cleanText(action, 80),
    details: safeDetails,
    criadaEm: admin.firestore.FieldValue.serverTimestamp()
  });
}

async function issueCompanySession(ref) {
  const token = `v2.${ref.id}.${crypto.randomBytes(32).toString('hex')}`;
  const now = Date.now();
  const tokenHash = hashSecret(token);
  await db.runTransaction(async (tx) => {
    const snapshot = await tx.get(ref);
    const saved = snapshot.data()?.companySessions;
    const sessions = saved && typeof saved === 'object' ? { ...saved } : {};
    const activeSessions = Object.entries(sessions)
      .filter(([, session]) => Number(session?.expiresAtMs || 0) > now)
      .sort((a, b) => Number(b[1]?.issuedAtMs || 0) - Number(a[1]?.issuedAtMs || 0))
      .slice(0, 4);
    const nextSessions = Object.fromEntries(activeSessions);
    nextSessions[tokenHash] = { issuedAtMs: now, expiresAtMs: now + COMPANY_SESSION_MS };
    tx.set(ref, {
      companySessions: nextSessions,
      ultimoLoginEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
  });
  return token;
}

// Cliente do mototaxi fica conectado para sempre (ate sair ou trocar a senha), em ate 5 aparelhos.
// revokeOthers: troca de senha desconecta os outros aparelhos.
const CUSTOMER_MAX_SESSIONS = 5;
async function issueCustomerSession(ref, { revokeOthers = false } = {}) {
  const token = crypto.randomBytes(32).toString('hex');
  const hash = hashSecret(token);
  const now = Date.now();
  const current = revokeOthers ? {} : ((await ref.get()).data() || {});
  const previous = [...(Array.isArray(current.sessionTokenHashes) ? current.sessionTokenHashes : []),
    ...(current.sessionTokenHash && !(current.sessionExpiresAtMs && current.sessionExpiresAtMs <= now) ? [current.sessionTokenHash] : [])];
  const sessionTokenHashes = [...new Set([...previous, hash])].slice(-CUSTOMER_MAX_SESSIONS);
  await ref.set({
    sessionTokenHash: hash,
    sessionTokenHashes,
    sessionIssuedAtMs: now,
    sessionExpiresAtMs: admin.firestore.FieldValue.delete(),
    ultimoLoginEm: admin.firestore.FieldValue.serverTimestamp(),
    atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true });
  return token;
}

async function issueCarCustomerSession(ref) {
  const token = `v2.${ref.id}.${crypto.randomBytes(32).toString('hex')}`;
  const now = Date.now();
  await ref.set({
    sessionTokenHash: hashSecret(token),
    sessionIssuedAtMs: now,
    sessionExpiresAtMs: now + CAR_CUSTOMER_SESSION_MS,
    ultimoLoginEm: admin.firestore.FieldValue.serverTimestamp(),
    atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true });
  return token;
}

function customerProfileComplete(data = {}) {
  return !!(
    data.whatsappVerificadoEm
    && data.cpfHash
    && validBirthDate(data.dataNascimento)
    && validDriverPhoto(data.fotoCliente)
    && data.passwordHash
    && data.passwordSalt
  );
}

// Economia do banco: o app do cliente confere o login ao abrir, no acompanhamento e no chat.
// O login fica guardado por 10 min e cai na hora em que o servidor grava o cadastro do cliente
// (sair, trocar a senha, excluir a conta). Chave que nao vale fica guardada 1 min.
const customerSessionCache = new Map();
const CUSTOMER_SESSION_CACHE_MS = 10 * 60 * 1000;
async function findCustomerSession(token) {
  const value = String(token || '').trim();
  if (!value) return null;
  const hash = hashSecret(value);
  const saved = customerSessionCache.get(hash);
  if (saved && Date.now() - saved.at < (saved.session ? CUSTOMER_SESSION_CACHE_MS : 60000)
    && (!saved.session || savedAfterLastWrite(customerWrittenAt, saved.session.customerId, saved.at))) return saved.session;
  const session = await loadCustomerSession(value, hash);
  customerSessionCache.set(hash, { at: Date.now(), session });
  if (customerSessionCache.size > 3000) customerSessionCache.delete(customerSessionCache.keys().next().value);
  return session;
}

async function loadCustomerSession(value, hash) {
  // Primeiro a lista de aparelhos (todo login novo entra nela); o campo antigo so se nao achar.
  // Antes era o contrario e quase toda conferida pagava 2 consultas.
  let snap = await db.collection('clientes').where('sessionTokenHashes', 'array-contains', hash).limit(1).get();
  if (snap.empty) snap = await db.collection('clientes').where('sessionTokenHash', '==', hash).limit(1).get();
  if (snap.empty) return null;
  const customerSnap = snap.docs[0];
  const customer = customerSnap.data() || {};
  const expiresAt = Number(customer.sessionExpiresAtMs || 0);
  if (expiresAt && expiresAt <= Date.now()) return null;
  // Login antigo (de 90 dias): passa a valer para sempre neste aparelho.
  if (expiresAt || !(customer.sessionTokenHashes || []).includes(hash)) {
    customerSnap.ref.set({
      sessionExpiresAtMs: admin.firestore.FieldValue.delete(),
      sessionTokenHashes: admin.firestore.FieldValue.arrayUnion(hash)
    }, { merge: true }).catch(() => {});
  }
  return { customerSnap, customer, customerId: customerSnap.id };
}

function carCustomerProfileComplete(data = {}) {
  return !!(
    data.whatsappVerificadoEm
    && data.cpfHash
    && validBirthDate(data.dataNascimento)
    && validDriverPhoto(data.fotoCliente)
    && data.passwordHash
    && data.passwordSalt
    && data.status !== 'bloqueada'
  );
}

function publicCarCustomer(data = {}, id = '') {
  return {
    id,
    nome: cleanText(data.nome, 80),
    telefoneCliente: onlyDigits(data.telefoneCliente || id).slice(0, 11),
    fotoCliente: validDriverPhoto(data.fotoCliente) || '',
    cpfFinal: onlyDigits(data.cpfFinal).slice(-4),
    dataNascimento: data.dataNascimento || '',
    cadastroCompleto: carCustomerProfileComplete(data)
  };
}

async function findCarCustomerSession(token) {
  const value = String(token || '').trim();
  if (!value) return null;
  let customerSnap = null;
  const parts = value.split('.');
  if (parts.length === 3 && parts[0] === 'v2' && /^\d{10,11}$/.test(parts[1])) {
    const direct = await db.collection('carroClientes').doc(parts[1]).get();
    if (!direct.exists || !safeEqual(direct.data()?.sessionTokenHash || '', hashSecret(value))) return null;
    customerSnap = direct;
  } else {
    const snap = await db.collection('carroClientes').where('sessionTokenHash', '==', hashSecret(value)).limit(1).get();
    if (snap.empty) return null;
    customerSnap = snap.docs[0];
  }
  const customer = customerSnap.data() || {};
  const expiresAt = Number(customer.sessionExpiresAtMs || 0);
  if ((expiresAt && expiresAt <= Date.now()) || customer.status === 'bloqueada') return null;
  return { customerSnap, customer, customerId: customerSnap.id };
}

async function assertCarCustomer(req, res, next) {
  try {
    const header = String(req.header('authorization') || '');
    const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    const session = await findCarCustomerSession(token);
    if (!session || !carCustomerProfileComplete(session.customer)) {
      return res.status(401).json({ error: 'sessao_carroja_invalida', message: 'Entre novamente no CarroJa.' });
    }
    req.carCustomer = session.customer;
    req.carCustomerId = session.customerId;
    req.carCustomerSnap = session.customerSnap;
    return next();
  } catch (error) {
    return next(error);
  }
}

async function completedCarCustomerRides(deviceId) {
  if (!deviceId) return 0;
  const byDevice = await db.collection('corridasCarro')
    .where('clienteDeviceId', '==', deviceId)
    .where('status', '==', 'finalizada')
    .limit(CAR_FREE_RIDES)
    .get();
  return byDevice.size;
}

async function resolveCarCustomerOrGuest(req, res, next, enforceFreeRideLimit) {
  try {
    const header = String(req.header('authorization') || '');
    const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    const session = await findCarCustomerSession(token);
    if (session && carCustomerProfileComplete(session.customer)) {
      req.carCustomer = session.customer;
      req.carCustomerId = session.customerId;
      req.carCustomerSnap = session.customerSnap;
      req.carCustomerAuthenticated = true;
      return next();
    }
    // Guest mode — check device id and free rides
    const deviceId = validDeviceId(req.body?.deviceId || req.query?.deviceId || req.header('x-device-id') || '');
    if (!deviceId) {
      return res.status(401).json({ error: 'sessao_carroja_invalida', message: 'Entre novamente no CarroJa.' });
    }
    const completedRides = enforceFreeRideLimit ? await completedCarCustomerRides(deviceId) : 0;
    if (enforceFreeRideLimit && completedRides >= CAR_FREE_RIDES) {
      return res.status(403).json({
        error: 'cadastro_cliente_obrigatorio',
        message: `Voce ja completou ${CAR_FREE_RIDES} corrida(s). Faca seu cadastro para continuar usando o CarroJa.`,
        completedRides,
        freeRideLimit: CAR_FREE_RIDES,
        registrationRequired: true
      });
    }
    req.carCustomer = null;
    req.carCustomerId = null;
    req.carCustomerSnap = null;
    req.carCustomerAuthenticated = false;
    req.carGuestDeviceId = deviceId;
    req.carGuestCompletedRides = completedRides;
    return next();
  } catch (error) {
    return next(error);
  }
}

function assertCarCustomerOrGuest(req, res, next) {
  return resolveCarCustomerOrGuest(req, res, next, true);
}

function assertCarCustomerOrGuestAccess(req, res, next) {
  return resolveCarCustomerOrGuest(req, res, next, false);
}

function carRideBelongsToRequester(ride = {}, req) {
  if (req.carCustomerAuthenticated) return String(ride.passageiroId || '') === String(req.carCustomerId || '');
  return !!req.carGuestDeviceId && validDeviceId(ride.clienteDeviceId) === req.carGuestDeviceId;
}

function carDriverStatus(driver = {}) {
  const car = driver.carro && typeof driver.carro === 'object' ? driver.carro : driver;
  const status = String(car.status || '');
  if (status === 'aprovado' || status === 'bloqueado') return status;
  return car.modelo || car.placa || status ? 'aguardando_aprovacao' : 'nao_cadastrado';
}

function publicCarDriver(driver = {}, cpf = '', carProfile = null) {
  const car = carProfile || driver.carro || {};
  return {
    cpf: onlyDigits(cpf || driver.cpf),
    nome: cleanText(driver.nome, 80),
    telefone: onlyDigits(driver.telefone).slice(0, 11),
    fotoMotoboy: validDriverPhoto(driver.fotoMotoboy) || '',
    status: carDriverStatus(car),
    online: car.online === true && carDriverStatus(car) === 'aprovado',
    modelo: cleanText(car.modelo, 80),
    ano: cleanText(car.ano, 4),
    placa: cleanText(car.placa, 8).toUpperCase(),
    cor: cleanText(car.cor, 40),
    cidadeBase: cleanText(car.cidadeBase, 80),
    fotoCarro: validDriverPhoto(car.fotoCarro) || '',
    crlvCadastrado: !!validDriverDocument(car.crlvFoto),
    mercadoPagoConectado: !!driver.mercadoPago?.accessToken,
    motivoBloqueio: cleanText(car.motivoBloqueio, 180)
  };
}

async function getCarDriverProfile(driverCpf, fallbackDriver = null) {
  const cpf = onlyDigits(driverCpf);
  const cached = carDriverCache.get(cpf);
  if (cached && cached.expiresAt > Date.now() && savedAfterLastWrite(carDriverWrittenAt, cpf, cached.at || 0)) return cached.car;
  const snap = await db.collection('carroMotoristas').doc(cpf).get();
  const car = snap.exists ? snap.data() || {} : fallbackDriver?.carro || {};
  carDriverCache.set(cpf, { car, at: Date.now(), expiresAt: Date.now() + DRIVER_PROOF_CACHE_MS });
  return car;
}

function clearCarDriverCache(driverCpf = '') {
  const cpf = onlyDigits(driverCpf);
  if (cpf) carDriverCache.delete(cpf);
  else carDriverCache.clear();
}

function clearDriverProofCache(driverCpf = '') {
  const cpf = onlyDigits(driverCpf);
  // Sem motoboy definido nao apaga nada (antes apagava o guardado de todos e cada um relia o banco).
  if (!cpf) return;
  for (const key of driverProofCache.keys()) {
    if (key.startsWith(`${cpf}:`)) {
      driverProofCache.delete(key);
    }
  }
}

async function getApprovedCarDriver(driverCpf, body = {}) {
  const driver = await getDriverWithProof(driverCpf, body);
  const car = await getCarDriverProfile(driverCpf, driver);
  const status = carDriverStatus(car);
  if (status !== 'aprovado') {
    const error = new Error(status === 'bloqueado'
      ? 'Seu cadastro de carro foi bloqueado pelo dono.'
      : 'Seu cadastro de carro ainda aguarda aprovacao do dono.');
    error.status = 403;
    error.code = status === 'bloqueado' ? 'carro_bloqueado' : 'carro_aguardando_aprovacao';
    throw error;
  }
  return { ...driver, carro: car };
}

async function completedCustomerRides(deviceId) {
  if (!deviceId) return 0;
  const byDevice = await db.collection('corridas')
    .where('clienteDeviceId', '==', deviceId)
    .where('status', '==', 'finalizada')
    .limit(CUSTOMER_FREE_RIDES)
    .get();
  return byDevice.size;
}

function publicCompany(data = {}, id = '') {
  const status = companyStatus(data);
  return {
    id,
    empresa: data.empresa || '',
    responsavel: data.responsavel || '',
    email: data.email || '',
    telefoneEmpresa: data.telefoneEmpresa || id,
    telefoneContato: data.telefoneContato || data.telefoneEmpresa || id,
    retirada: data.retirada || '',
    status,
    aprovada: status === 'aprovada',
    bloqueada: status === 'bloqueada',
    pagamentoModo: data.pagamentoModo === 'mercadopago' ? 'mercadopago' : 'pix_manual',
    mercadoPagoEmpresaConectado: !!data.ultimoDepositoMercadoPagoEm,
    integracaoAtiva: !!data.integracaoAtiva,
    integracaoProtegida: !!(data.integracaoProtegida || data.integracaoTokenEncrypted),
    integracaoNome: data.integracaoNome || '',
    integracaoCodigoLoja: data.integracaoCodigoLoja || '',
    integracaoTipoEntrega: data.integracaoTipoEntrega || '',
    pediplusAtivo: !!data.pediplusAtivo,
    pediplusProtegido: !!(data.pediplusProtegido || data.pediplusTokenEncrypted),
    pediplusTipoEntrega: data.pediplusTipoEntrega || '',
    pedidosMensagemAtivos: !!data.pedidosMensagemAtivos,
    pedidosMensagemTaxaPercentual: Number(data.pedidosMensagemTaxaPercentual || 0),
    pedidosMensagemGrupoConfigurado: !!data.pedidosMensagemGrupoJid,
    pedidosMensagemWebhookConfigurado: !!data.pedidosMensagemWebhookSecretHash,
    ...companyBalance(data)
  };
}

function companyStatus(data = {}) {
  const status = String(data.status || '').trim();
  if (status === 'aguardando_aprovacao' || status === 'bloqueada') return status;
  return 'aprovada';
}

function assertCompanyApproved(req, res, next) {
  const status = companyStatus(req.company);
  if (status !== 'aprovada') {
    return res.status(403).json({
      error: status === 'bloqueada' ? 'empresa_bloqueada' : 'empresa_aguardando_aprovacao',
      message: status === 'bloqueada'
        ? 'Esta empresa esta bloqueada pelo dono. Fale com o suporte MotoJa.'
        : 'Cadastro da empresa aguardando aprovacao do dono. Depois de aprovado, voce podera pedir deposito e chamar motoboy.'
    });
  }
  return next();
}

function publicCustomer(data = {}, id = '') {
  return {
    id,
    nome: data.nome || '',
    telefoneCliente: data.telefoneCliente || id,
    origem: data.origem || '',
    fotoCliente: validDriverPhoto(data.fotoCliente) || '',
    cpfFinal: onlyDigits(data.cpfFinal).slice(-4),
    dataNascimento: data.dataNascimento || '',
    cadastroCompleto: customerProfileComplete(data)
  };
}

async function findCompanySession(token) {
  const value = String(token || '').trim();
  if (!value) return null;
  const tokenHash = hashSecret(value);
  const tokenParts = value.split('.');
  if (tokenParts.length === 3 && tokenParts[0] === 'v2' && /^\d{10,11}$/.test(tokenParts[1])) {
    const companySnap = await db.collection('empresas').doc(tokenParts[1]).get();
    if (!companySnap.exists) return null;
    const company = companySnap.data() || {};
    const session = company.companySessions?.[tokenHash];
    if (!session || Number(session.expiresAtMs || 0) <= Date.now()) return null;
    return { companySnap, company, companyId: companySnap.id, sessionHash: tokenHash };
  }
  const snap = await db.collection('empresas').where('sessionTokenHash', '==', tokenHash).limit(1).get();
  if (snap.empty) return null;
  const companySnap = snap.docs[0];
  const company = companySnap.data() || {};
  const expiresAt = Number(company.sessionExpiresAtMs || 0);
  const legacyIssuedAt = timestampMs(company.ultimoLoginEm);
  if ((expiresAt && expiresAt <= Date.now()) || (!expiresAt && (!legacyIssuedAt || Date.now() - legacyIssuedAt > COMPANY_SESSION_MS))) {
    return null;
  }
  return { companySnap, company, companyId: companySnap.id, legacySession: true };
}

// Economia do banco: o painel da empresa pergunta pedidos/saldo a cada 30 s. Nas consultas so
// de leitura (GET) a sessao fica guardada por 10 min (antes 45 s), mas cai na hora em que o
// servidor grava o cadastro da empresa (saldo, entrega, plano). Acoes sempre conferem no banco.
const companySessionCache = new Map();
const COMPANY_SESSION_CACHE_MS = 10 * 60 * 1000;
async function cachedCompanySession(token, readOnly) {
  const key = hashSecret(token);
  const saved = companySessionCache.get(key);
  if (readOnly && saved && Date.now() - saved.at < COMPANY_SESSION_CACHE_MS && savedAfterLastWrite(companyWrittenAt, saved.session?.companyId, saved.at)) return saved.session;
  const session = await findCompanySession(token);
  if (session) {
    companySessionCache.set(key, { at: Date.now(), session });
    if (companySessionCache.size > 2000) companySessionCache.delete(companySessionCache.keys().next().value);
  } else companySessionCache.delete(key);
  return session;
}

async function assertCompany(req, res, next) {
  try {
    const header = String(req.header('authorization') || '');
    const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    if (!token) return res.status(401).json({ error: 'empresa_login_obrigatorio' });
    const session = await cachedCompanySession(token, req.method === 'GET');
    if (!session) return res.status(401).json({ error: 'sessao_empresa_invalida' });
    req.companySnap = session.companySnap;
    req.company = session.company;
    req.companyId = session.companyId;
    req.companySessionHash = session.sessionHash || '';
    req.companyLegacySession = session.legacySession === true;
    return next();
  } catch (error) {
    return next(error);
  }
}

function emitDeliveryTracking(companyId, event) {
  if (event?.deliveryId && event.status) { driverAvailability.job('deliveries', event.deliveryId, event.status); driverAvailabilitySocket.publishAll(); }
  const id = onlyDigits(companyId);
  if (!id) return;
  io.to(`company:${id}`).emit('delivery:tracking', serializeFirestore(event));
}

function emitSupportOperationsRefresh() {
  supportOperationsCache = null;
  io.to('support:operations').emit('support:refresh', { at: Date.now() });
}

function disconnectSupportSockets(accountId) {
  for (const socket of io.sockets.sockets.values()) {
    if (socket.data.supportAccountId === accountId) socket.disconnect(true);
  }
}

// Motoboy: vale a chave do celular (driverToken). CNH + telefone (app antigo) so na
// transicao e so para quem ainda nao tem nenhuma chave (driver-sessions.js).
function assertDriverProof(driver = {}, body = {}, { requireSession = false } = {}) {
  const token = String(body.driverToken || '');
  if (token) {
    if (driverSessionValid(driver, token, hashSecret, safeEqual)) return;
    const error = new Error('Seu acesso neste celular expirou. Entre de novo com o código do WhatsApp.');
    error.status = 401;
    error.code = 'sessao_motoboy_invalida';
    throw error;
  }
  if (requireSession || !legacyProofAllowed(driver)) {
    const error = new Error('Entre de novo: toque em "Já sou cadastrado" e receba o código no WhatsApp.');
    error.status = 401;
    error.code = 'sessao_motoboy_obrigatoria';
    throw error;
  }
  assertLegacyDriverProof(driver, body);
}

function assertLegacyDriverProof(driver = {}, body = {}) {
  const expectedCnh = onlyDigits(driver.cnh);
  const expectedPhone = onlyDigits(driver.telefone);
  const givenCnh = onlyDigits(body.driverCnh);
  const givenPhone = onlyDigits(body.driverTelefone);

  if (!expectedCnh || !expectedPhone || expectedCnh !== givenCnh || expectedPhone !== givenPhone) {
    const error = new Error('Dados do motoboy nao conferem. Entre novamente no painel.');
    error.status = 401;
    error.code = 'dados_motoboy_nao_conferem';
    throw error;
  }
}

async function getDriverWithProof(driverCpf, body = {}, options = {}) {
  const proofKey = body.driverToken ? `t:${hashSecret(String(body.driverToken))}` : `l:${onlyDigits(body.driverCnh)}:${onlyDigits(body.driverTelefone)}`;
  const cacheKey = `${driverCpf}:${proofKey}:${options.requireSession ? 's' : ''}`;
  const cached = driverProofCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() && savedAfterLastWrite(driverWrittenAt, driverCpf, cached.at || 0)) {
    if (cached.driver?.status === 'bloqueado') {
      const error = new Error('Motoboy bloqueado pelo dono. Fale com o suporte MotoJa.');
      error.status = 403;
      error.code = 'motoboy_bloqueado';
      throw error;
    }
    return cached.driver;
  }

  const driverSnap = await db.collection('motoboys').doc(driverCpf).get();
  if (!driverSnap.exists) {
    const error = new Error('Motoboy nao cadastrado.');
    error.status = 404;
    error.code = 'motoboy_nao_cadastrado';
    throw error;
  }

  const driver = driverSnap.data() || {};
  if (driver.status === 'bloqueado') {
    const error = new Error('Motoboy bloqueado pelo dono. Fale com o suporte MotoJa.');
    error.status = 403;
    error.code = 'motoboy_bloqueado';
    throw error;
  }
  assertDriverProof(driver, body, options);
  driverProofCache.set(cacheKey, { driver, at: Date.now(), expiresAt: Date.now() + DRIVER_PROOF_CACHE_MS });
  return driver;
}

function companyRefFromPhone(phone) {
  const id = onlyDigits(phone);
  if (id.length < 10 || id.length > 11) return null;
  return db.collection('empresas').doc(id);
}

function companyBalance(data = {}) {
  const saldo = money(data.saldo || 0);
  const reservado = money(data.reservado || 0);
  return {
    saldo,
    reservado,
    disponivel: money(saldo - reservado)
  };
}

function ledgerRef(companyId) {
  return db.collection('empresas').doc(companyId).collection('movimentacoes').doc();
}

function depositPublicData(body) {
  return {
    empresa: String(body.empresa || '').slice(0, 120).trim(),
    responsavel: String(body.responsavel || '').slice(0, 120).trim(),
    telefoneEmpresa: onlyDigits(body.telefoneEmpresa),
    valor: money(body.valor),
    metodo: String(body.metodo || 'pix_manual').slice(0, 40).trim()
  };
}

function appUrl(path) {
  return `${String(process.env.APP_BASE_URL || '').replace(/\/$/, '')}${path}`;
}

function backendUrl(path) {
  return `${BACKEND_BASE_URL}${path}`;
}

function mercadoPagoWebhookUrl(params = {}) {
  const query = new URLSearchParams(params);
  const suffix = query.toString() ? `?${query.toString()}` : '';
  return backendUrl(`/api/mercadopago/webhook${suffix}`);
}

function whatsappLink(phone, message) {
  const digits = onlyDigits(phone);
  if (!digits) return '';
  const withCountry = digits.startsWith('55') ? digits : `55${digits}`;
  return `https://api.whatsapp.com/send?phone=${withCountry}&text=${encodeURIComponent(message)}`;
}

function escapeTelegram(text) {
  return String(text || '').replace(/[&<>]/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;'
  }[char]));
}

function ridePublicData(ride) {
  return {
    clientRequestId: String(ride.clientRequestId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80),
    nome: String(ride.nome || ''),
    telefoneCliente: onlyDigits(ride.telefoneCliente),
    origem: String(ride.origem || ''),
    origemDigitada: String(ride.origemDigitada || ride.origem || ''),
    origemEncontrada: String(ride.origemEncontrada || ride.origem || ''),
    origemLat: Number(ride.origemLat || 0),
    origemLon: Number(ride.origemLon || 0),
    destino: String(ride.destino || ''),
    destinoEncontrado: String(ride.destinoEncontrado || ride.destino || ''),
    destinoLat: Number(ride.destinoLat || 0),
    destinoLon: Number(ride.destinoLon || 0),
    km: Number(ride.km || 0),
    valor: money(ride.valor),
    precoLabel: String(ride.precoLabel || ''),
    origemMapa: String(ride.origemMapa || ''),
    cidadeOperacao: canonicalRideCity(ride.cidadeOperacao, ''),
    clienteDeviceId: validDeviceId(ride.clienteDeviceId),
    ...standaloneDeliveryData(ride)
  };
}

// Entrega avulsa: usa o mesmo fluxo e a mesma tabela da corrida, com os dados
// de quem recebe. O codigo de entrega e gerado somente no servidor.
function isStandaloneDelivery(ride = {}) {
  return ride.modalidade === 'entrega_avulsa';
}

function standaloneDeliveryData(ride = {}) {
  if (!isStandaloneDelivery(ride)) return {};
  return {
    modalidade: 'entrega_avulsa',
    itemEntrega: cleanText(ride.itemEntrega, 120),
    nomeRecebedor: cleanText(ride.nomeRecebedor, 80),
    telefoneRecebedor: onlyDigits(ride.telefoneRecebedor).slice(0, 11),
    observacaoEntrega: cleanText(ride.observacaoEntrega, 200)
  };
}

function standaloneDeliveryCode() {
  return String(crypto.randomInt(1000, 10000));
}

const STANDALONE_DELIVERY_CODE_MAX_ATTEMPTS = 5;

function carRidePublicData(ride = {}) {
  const routeGeometry = Array.isArray(ride.routeGeometry)
    ? ride.routeGeometry.slice(0, 700).map((point) => [Number(point?.[0]), Number(point?.[1])])
      .filter(([lat, lon]) => validCoordinate({ lat, lon }))
    : [];
  return {
    clientRequestId: String(ride.clientRequestId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80),
    origem: cleanText(ride.origem, 300),
    origemEncontrada: cleanText(ride.origemEncontrada || ride.origem, 300),
    origemLat: Number(ride.origemLat || 0),
    origemLon: Number(ride.origemLon || 0),
    destino: cleanText(ride.destino, 300),
    destinoEncontrado: cleanText(ride.destinoEncontrado || ride.destino, 300),
    destinoLat: Number(ride.destinoLat || 0),
    destinoLon: Number(ride.destinoLon || 0),
    cidadeOperacao: cleanText(ride.cidadeOperacao, 80),
    observacao: cleanText(ride.observacao, 240),
    routeGeometry,
    pagamentoModo: ['dinheiro', 'pix', 'mercadopago'].includes(String(ride.pagamentoModo || ''))
      ? String(ride.pagamentoModo)
      : 'pix'
  };
}

function carRideForCustomer(id, ride = {}) {
  const car = ride.carro || {};
  return {
    id,
    status: String(ride.status || ''),
    origem: cleanText(ride.origemEncontrada || ride.origem, 300),
    origemLat: Number(ride.origemLat || 0),
    origemLon: Number(ride.origemLon || 0),
    destino: cleanText(ride.destinoEncontrado || ride.destino, 300),
    destinoLat: Number(ride.destinoLat || 0),
    destinoLon: Number(ride.destinoLon || 0),
    routeGeometry: Array.isArray(ride.routeGeometry) ? ride.routeGeometry : [],
    km: Number(ride.km || 0),
    valor: money(ride.valor),
    tarifaPeriodo: String(ride.tarifaPeriodo || ''),
    tarifaPorKm: Number(ride.tarifaPorKm || 0),
    tarifaLabel: String(ride.tarifaLabel || ''),
    motorista: cleanText(ride.motorista, 80),
    motoristaFoto: validDriverPhoto(ride.motoristaFoto) || '',
    motoristaTelefone: onlyDigits(ride.motoristaTelefone).slice(0, 11),
    carro: ride.motoristaCpf ? {
      modelo: cleanText(car.modelo, 80),
      placa: cleanText(car.placa, 8).toUpperCase(),
      cor: cleanText(car.cor, 40),
      foto: validDriverPhoto(car.fotoCarro) || ''
    } : null,
    motoristaLocalizacao: ['aceita', 'motorista_chegou', 'em_andamento'].includes(ride.status)
      ? serializeFirestore(ride.motoristaLocalizacao || null)
      : null,
    rastreamentoAtivo: ride.rastreamentoAtivo === true,
    pagamento: ride.pagamento ? {
      status: String(ride.pagamento.status || ''),
      valido: ride.pagamento.valido === true,
      initPoint: String(ride.pagamento.initPoint || ''),
      total: money(ride.pagamento.total || ride.valor || 0)
    } : null,
    criadaEmMs: timestampMs(ride.criadaEm),
    aceitaEmMs: timestampMs(ride.aceitaEm),
    iniciadaEmMs: timestampMs(ride.iniciadaEm),
    finalizadaEmMs: timestampMs(ride.finalizadaEm)
  };
}

function deliveryPublicData(delivery) {
  return {
    entregaNaNota: delivery.entregaNaNota === true,
    regiaoEntrega: cleanText(delivery.regiaoEntrega || '', 40),
    clientRequestId: String(delivery.clientRequestId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80),
    empresa: String(delivery.empresa || '').slice(0, 120).trim(),
    responsavel: String(delivery.responsavel || '').slice(0, 120).trim(),
    telefoneEmpresa: onlyDigits(delivery.telefoneEmpresa),
    telefoneContato: onlyDigits(delivery.telefoneContato).slice(0, 11),
    tipoEntrega: String(delivery.tipoEntrega || 'Delivery / encomendas').slice(0, 80).trim(),
    retirada: String(delivery.retirada || '').slice(0, 300).trim(),
    retiradaEncontrada: String(delivery.retiradaEncontrada || delivery.retirada || '').slice(0, 300).trim(),
    retiradaLat: Number(delivery.retiradaLat || 0),
    retiradaLon: Number(delivery.retiradaLon || 0),
    entrega: String(delivery.entrega || '').slice(0, 300).trim(),
    entregaLat: Number(delivery.entregaLat || 0),
    entregaLon: Number(delivery.entregaLon || 0),
    entregaEncontrada: String(delivery.entregaEncontrada || delivery.entrega || '').slice(0, 300).trim(),
    recebedor: String(delivery.recebedor || '').slice(0, 120).trim(),
    telefoneRecebedor: onlyDigits(delivery.telefoneRecebedor).slice(0, 13),
    enderecosExtras: String(delivery.enderecosExtras || '').slice(0, 1200).trim(),
    pontosExtras: Array.isArray(delivery.pontosExtras) ? delivery.pontosExtras.slice(0, 29).map((p, index) => ({
      ordem: Number(p.ordem || index + 2),
      digitado: String(p.digitado || '').slice(0, 180).trim(),
      encontrado: String(p.encontrado || '').slice(0, 220).trim(),
      recebedor: String(p.recebedor || '').slice(0, 120).trim(),
      telefoneRecebedor: onlyDigits(p.telefoneRecebedor).slice(0, 13),
      lat: Number(p.lat || 0),
      lon: Number(p.lon || 0),
      mapa: String(p.mapa || '').slice(0, 260).trim(),
    })) : [],
    descricao: String(delivery.descricao || '').slice(0, 500).trim(),
    observacao: String(delivery.observacao || '').slice(0, 500).trim(),
    dadosNaNota: delivery.dadosNaNota === true || (
      !String(delivery.recebedor || '').trim()
      && !onlyDigits(delivery.telefoneRecebedor)
      && !String(delivery.descricao || '').trim()
      && !String(delivery.observacao || '').trim()
      && (!Array.isArray(delivery.pontosExtras) || delivery.pontosExtras.every((p) => (
        !String(p?.recebedor || '').trim() && !onlyDigits(p?.telefoneRecebedor)
      )))
    ),
    integracaoOrigem: String(delivery.integracaoOrigem || '').slice(0, 60).trim(),
    integracaoPedidoId: String(delivery.integracaoPedidoId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80),
    integracaoPedidoRecebidoEm: String(delivery.integracaoPedidoRecebidoEm || '').slice(0, 80).trim(),
    paradas: deliveryStopCount(delivery.paradas),
    km: Number(delivery.km || 0),
    valor: money(delivery.valor),
    precoLabel: String(delivery.precoLabel || ''),
    retiradaMapa: String(delivery.retiradaMapa || '')
  };
}

// Grupo do Telegram de cada cidade. Sem o grupo da cidade configurado, o aviso nao sai:
// mandar para o grupo de Conchal confundiria corrida de uma cidade com outra.
function telegramGroupChat(city) {
  if (city === 'aguai') return String(process.env.TELEGRAM_CHAT_ID_AGUAI || '').trim();
  if (city === 'engenheiro_coelho') return String(process.env.TELEGRAM_CHAT_ID_ENGENHEIRO_COELHO || '').trim();
  if (city === 'araras') return String(process.env.TELEGRAM_CHAT_ID_ARARAS || '').trim();
  return String(process.env.TELEGRAM_CHAT_ID || '').trim();
}

async function notifyTelegramAboutRide(rideId, ride) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const city = rideOperatingCity(ride);
  const chatId = telegramGroupChat(city);
  if (!token || !chatId) return { sent: false, skipped: true };

  const value = driverGainText('corrida', ride);
  const km = Number(ride.km || 0).toFixed(2).replace('.', ',');
  const appLink = process.env.APP_BASE_URL
    ? appUrl('/motoboy.html')
    : 'https://nexusmotoja.com.br/motoboy.html';
  const originMap = ride.origemMapa ? `\nMapa origem: ${ride.origemMapa}` : '';
  // Entrega avulsa (cliente enviando algo): o motoboy leva a bag, nao o capacete do passageiro.
  const avulsa = isStandaloneDelivery(ride);
  const message = [
    avulsa ? '<b>📦 NOVA ENTREGA AVULSA TOCANDO</b>\n<b>Leve a bag 🎒</b>' : '<b>NOVA CORRIDA TOCANDO</b>',
    '',
    `<b>Cidade:</b> ${escapeTelegram(rideCityLabel(city))}`,
    `<b>Cliente:</b> ${escapeTelegram(ride.nome || 'Cliente')}`,
    ...(avulsa ? [`<b>Levar:</b> ${escapeTelegram(ride.itemEntrega || 'encomenda')}`, `<b>Quem recebe:</b> ${escapeTelegram(ride.nomeRecebedor || '-')}`] : []),
    `<b>Você recebe:</b> ${escapeTelegram(value)}`,
    `<b>Distancia:</b> ${escapeTelegram(km)} km`,
    `<b>${avulsa ? 'Buscar em' : 'Origem'}:</b> ${escapeTelegram(ride.origem || '-')}${escapeTelegram(originMap)}`,
    `<b>${avulsa ? 'Entregar em' : 'Destino'}:</b> ${escapeTelegram(ride.destino || '-')}`,
    '',
    `<b>Expira em:</b> ${RIDE_EXPIRE_MINUTES} minutos`,
    '',
    `Abra o app do motorista para aceitar:\n${escapeTelegram(appLink)}`,
    '',
    `Codigo: <code>${escapeTelegram(rideId)}</code>`
  ].join('\n');

  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: message,
      parse_mode: 'HTML',
      disable_web_page_preview: true
    })
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.description || `Telegram error ${response.status}`);
    error.status = response.status;
    throw error;
  }

  return { sent: true, messageId: data.result?.message_id || null };
}

async function notifyTelegramAboutDelivery(deliveryId, delivery) {
  // Entrega do plano com motoboy fixo: ele aceita sozinho e o grupo recebe o aviso
  // de que ela ja tem motoboy (so ele ve e pega no app).
  if (onlyDigits(delivery.motoboyExclusivoCpf).length === 11) {
    const auto = await autoAcceptPlanDelivery(deliveryId);
    return auto.accepted ? auto.telegram : { sent: false, skipped: auto.reason };
  }
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = telegramGroupChat(deliveryOperatingCity(delivery));
  if (!token || !chatId) return { sent: false, skipped: true };

  const value = driverGainText('entrega', delivery);
  const km = Number(delivery.km || 0).toFixed(2).replace('.', ',');
  const appLink = process.env.APP_BASE_URL
    ? appUrl('/motoboy.html')
    : 'https://nexusmotoja.com.br/motoboy.html';
  const pickupMap = delivery.retiradaMapa ? `\nMapa retirada: ${delivery.retiradaMapa}` : '';
  const message = [
    '<b>NOVA ENTREGA EMPRESARIAL</b>',
    '',
    `<b>Empresa:</b> ${escapeTelegram(delivery.empresa || '-')}`,
    `<b>Responsavel:</b> ${escapeTelegram(delivery.responsavel || '-')}`,
    `<b>Tipo:</b> ${escapeTelegram(delivery.tipoEntrega || 'Delivery / encomendas')}`,
    `<b>Você recebe:</b> ${escapeTelegram(value)}`,
    delivery.entregaNaNota ? '<b>Chamada sem endereco:</b> um motoboy retira o lote; enderecos nas notas; rota nao calculada.' : `<b>Distancia:</b> ${escapeTelegram(km)} km`,
    `<b>${delivery.entregaNaNota ? 'Quantidade de entregas' : 'Paradas'}:</b> ${escapeTelegram(delivery.paradas || 1)}`,
    `<b>Retirada:</b> ${escapeTelegram(delivery.retirada || '-')}${escapeTelegram(pickupMap)}`,
    `<b>Entrega:</b> ${escapeTelegram(delivery.entrega || '-')}`,
    Array.isArray(delivery.pontosExtras) && delivery.pontosExtras.length ? `<b>Pontos extras:</b>\n${delivery.pontosExtras.map((p) => `${escapeTelegram(p.ordem || '')}. ${escapeTelegram(p.digitado || '')}\nRecebe: ${escapeTelegram(p.recebedor || '-')}${p.mapa ? `\nMapa: ${escapeTelegram(p.mapa)}` : ''}`).join('\n\n')}` : (delivery.enderecosExtras ? `<b>Pontos extras:</b> ${escapeTelegram(delivery.enderecosExtras)}` : ''),
    delivery.recebedor ? `<b>Recebedor:</b> ${escapeTelegram(delivery.recebedor)}` : '',
    delivery.descricao ? `<b>Pedido:</b> ${escapeTelegram(delivery.descricao)}` : '',
    delivery.observacao ? `<b>Obs:</b> ${escapeTelegram(delivery.observacao)}` : '',
    delivery.dadosNaNota ? '<b>Dados do cliente:</b> conferir na nota impressa' : '',
    '',
    `<b>Expira em:</b> ${DELIVERY_EXPIRE_MINUTES} minutos`,
    '',
    `Abra o app do motorista para aceitar:\n${escapeTelegram(appLink)}`,
    '',
    `Codigo: <code>${escapeTelegram(deliveryId)}</code>`
  ].filter(Boolean).join('\n');

  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: message,
      parse_mode: 'HTML',
      disable_web_page_preview: true
    })
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.description || `Telegram error ${response.status}`);
    error.status = response.status;
    throw error;
  }

  return { sent: true, messageId: data.result?.message_id || null };
}

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount())
});

const db = admin.firestore();
// Medidor de consumo do banco (painel do dono) e espelho ao vivo das corridas/entregas
// em andamento: as listas que os apps pedem toda hora saem da memoria, nao do banco.
const dbUsage = createDbUsage();
const CAR_LIVE_STATUSES = ['pendente', 'aceita', 'motorista_chegou', 'em_andamento'];
const liveJobs = createLiveJobs({
  db,
  // Motoboys ativos tambem: cada chamada (e cada repeticao do alerta, a cada 20 s) relia TODOS.
  watch: { corridas: ['pendente', 'aceita', 'retirada'], entregas: ['pendente', 'aceita', 'retirada'], corridasCarro: CAR_LIVE_STATUSES, motoboys: ['ativo'] },
  // A foto do documento da moto (ate 550 KB) nao e usada pelos avisos: fica fora da memoria.
  transform: { motoboys: ({ crlvFoto, ...driver }) => ({ ...driver, crlvCadastrado: !!crlvFoto }) },
  onReads: (n) => dbUsage.reads(n, 'espelho ao vivo (corridas, entregas e motoboys)'),
  onChange: liveJobChanged
});
// Motoboys ativos (para avisar das chamadas e a lista do app do cliente): pela memoria quando
// a escuta esta ligada (1 s de atraso depois de gravar nao muda nada aqui); senao pelo banco.
async function activeDriverDocs() {
  const docs = liveJobs.listening('motoboys')
    ? liveJobs.docs('motoboys')
    : (await db.collection('motoboys').where('status', '==', 'ativo').get()).docs;
  return { docs, size: docs.length, empty: docs.length === 0, forEach: (fn) => docs.forEach(fn) };
}
instrumentFirestore(admin.firestore, {
  onReads: (n) => dbUsage.reads(n),
  onWrite: (path) => { dbUsage.writes(1); liveJobs.noteWrite(path); noteDocWrite(path); }
});
// Quando o servidor grava o cadastro de uma empresa ou de um motoboy, o login guardado na
// memoria dele deixa de valer (le de novo, ja com o dado novo). Por isso o login pode ficar
// guardado por muito mais tempo sem mostrar saldo, cidade ou bloqueio velhos.
const DOC_WRITE_SETTLE_MS = 3000;
const companyWrittenAt = new Map();
const driverWrittenAt = new Map();
const carDriverWrittenAt = new Map();
const customerWrittenAt = new Map();
const supportWrittenAt = new Map();
let adminRepassesCache = null;
let adminRepassesWrittenAt = 0;
const driverRatingsCache = new Map();
const driverDebtCache = new Map();
function noteDocWrite(path) {
  const parts = String(path || '').split('/');
  if (parts[0] === 'motoboys' && parts[1]) driverDebtCache.delete(parts[1]);
  if (parts[0] === 'repassesMotoboy') driverDebtCache.clear();
  if (parts[0] === 'motoboys' && parts[2] === 'avaliacoes') driverRatingsCache.delete(parts[1]);
  // Repasse novo/pago ou divida de um motoboy da lista mudou: o painel rele os repasses.
  if (parts[0] === 'repassesMotoboy' || (parts[0] === 'motoboys' && parts.length === 2 && adminRepassesCache?.cpfs?.has(parts[1]))) {
    adminRepassesCache = null;
    adminRepassesWrittenAt = Date.now();
  }
  // Ganho gravado (resumosMotoboy/<cpf>/dias/...) ou plano reservado mudou: refaz o resumo do Inicio.
  if (parts[0] === 'resumosMotoboy' && parts[1]) forgetDriverSummary(parts[1]);
  if (parts[0] === 'planosAtivados') driverPlansCache.clear();
  if (parts.length !== 2 || !parts[1]) return;
  const map = parts[0] === 'empresas' ? companyWrittenAt : parts[0] === 'motoboys' ? driverWrittenAt
    : parts[0] === 'carroMotoristas' ? carDriverWrittenAt : parts[0] === 'clientes' ? customerWrittenAt
    : parts[0] === 'contasSuporte' ? supportWrittenAt : null;
  if (!map) return;
  map.delete(parts[1]);
  map.set(parts[1], Date.now());
  if (map.size > 5000) map.delete(map.keys().next().value);
}
// Guardado em `savedAt` ainda vale se foi lido depois da ultima gravacao (com folga do commit).
function savedAfterLastWrite(map, id, savedAt) {
  const writtenAt = map.get(String(id || ''));
  return !writtenAt || savedAt >= writtenAt + DOC_WRITE_SETTLE_MS;
}
// Corridas/entregas em andamento: pela memoria (espelho) quando da; senao pelo banco, como antes.
// Devolve no formato de resultado de consulta (docs, size, empty, forEach).
async function activeJobsSnapshot(collectionName, filter, fallback) {
  const docs = liveJobs.ready(collectionName)
    ? liveJobs.docs(collectionName, filter)
    : (await fallback()).docs.filter((doc) => !filter || filter(doc.data() || {}, doc));
  return { docs, size: docs.length, empty: docs.length === 0, forEach: (fn) => docs.forEach(fn) };
}
function liveJobChanged(collectionName, type, before, after) {
  if (collectionName === 'motoboys') return;
  // Corrida pedida pelo WhatsApp mudou (chegou, finalizou, expirou): confere os avisos ja.
  if (collectionName === 'corridas' && (before?.whatsappAcompanhar || after?.whatsappAcompanhar)) bookingDirty = true;
  if (type !== 'modified' || before?.status !== after?.status) invalidateOpenJobs();
}
// A escolha Disponivel/Indisponivel fica salva no cadastro do motoboy, para
// sobreviver a reinicios do servidor. So muda quando o motoboy troca ou e bloqueado.
const driverAvailability = createDriverAvailability({
  onPreference(cpf, desired) {
    db.collection('motoboys').doc(cpf).set({
      disponivelApp: desired,
      disponivelAppAtualizadoEm: admin.firestore.FieldValue.serverTimestamp(),
      disponivelAppAtualizadoEmMs: Date.now()
    }, { merge: true }).catch((error) => console.error('driver availability save failed', error));
  },
  // Disponivel da semana passada venceu: o app de quem esta conectado ja mostra Indisponivel.
  onExpire(cpfs) {
    setImmediate(() => {
      try { cpfs.forEach((cpf) => driverAvailabilitySocket.publish(cpf)); } catch (_) {}
    });
  }
});
function driverCallExpiry(kind, job) {
  return callOfferExpiry(kind, job, { rides: RIDE_EXPIRE_MS, deliveries: DELIVERY_EXPIRE_MS });
}
// Alerta insistente: repete o push da chamada para quem esta Disponivel ate
// alguem aceitar ou a oferta expirar. No Android atualizado, o áudio é um loop local.
const offerAlerts = createOfferAlerts({
  async loadPending(kind, id) {
    const name = kind === 'deliveries' ? 'entregas' : 'corridas';
    // Espelho ao vivo: a chamada ainda aberta esta na memoria (sem leitura a cada repeticao do alerta).
    const snap = liveJobs.ready(name) ? liveJobs.doc(name, id) : await db.collection(name).doc(id).get();
    const job = snap?.exists ? snap.data() : null;
    if (job?.status === 'pendente' && driverCallExpiry(kind, job) > Date.now()) return job;
    callPush.closed(kind, id).catch(error => console.error('call alert close failed', error?.message));
    return null;
  },
  send(kind, id, job, count) {
    return kind === 'deliveries' ? repeatDeliveryAlert(id, job, count) : repeatRideAlert(id, job, count);
  }
});
// Avisos de chamada no Telegram privado de cada motoboy (ver driver-telegram.js).
const driverTelegram = createDriverTelegram({ db, token: process.env.TELEGRAM_BOT_TOKEN, username: process.env.TELEGRAM_BOT_USERNAME });
const telegramWebhookSecret = () => hashSecret(`telegram-webhook:${process.env.TELEGRAM_BOT_TOKEN || ''}`).slice(0, 64);
const app = express();
const httpServer = createServer(app);
app.set('trust proxy', 1);

const DEFAULT_ALLOWED_ORIGINS = [
  'https://nexusmotoja.com.br',
  'https://www.nexusmotoja.com.br',
  'https://suporte.nexusmotoja.com.br',
  'https://nexusconchal.github.io',
  'https://motoboy-conchal.onrender.com',
  'http://127.0.0.1:8093',
  'http://localhost:8093'
].join(',');
const allowedOrigins = String(`${DEFAULT_ALLOWED_ORIGINS},${process.env.ALLOWED_ORIGINS || ''}`)
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean)
  .filter((origin, index, all) => all.indexOf(origin) === index);

const io = new SocketIOServer(httpServer, {
  cors: {
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
      return callback(new Error('Origin not allowed'));
    }
  },
  transports: ['websocket', 'polling']
});

io.use(async (socket, next) => {
  try {
    const token = String(socket.handshake.auth?.token || '');
    if (token.startsWith('support.v1.')) {
      const supportSession = await findSupportSession(token);
      if (!supportSession || supportAccountStatus(supportSession.account) !== 'aprovada') {
        return next(new Error('sessao_suporte_invalida'));
      }
      socket.data.supportAccountId = supportSession.accountId;
      return next();
    }
    const session = await findCompanySession(token);
    if (!session || companyStatus(session.company) !== 'aprovada') {
      return next(new Error('sessao_empresa_invalida'));
    }
    socket.data.companyId = session.companyId;
    return next();
  } catch (error) {
    return next(error);
  }
});

io.on('connection', (socket) => {
  if (socket.data.supportAccountId) socket.join('support:operations');
  else socket.join(`company:${socket.data.companyId}`);
});

async function loadDriverActiveJobs(cpf) {
  const groups = await Promise.all([
    ['corridas', 'rides', 'aceita'], ['entregas', 'deliveries', 'aceita'], ['entregas', 'deliveries', 'retirada']
  ].map(async ([collection, kind, status]) => {
    const snapshot = await activeJobsSnapshot(collection, (job) => onlyDigits(job.motoboyCpf) === cpf && job.status === status,
      () => db.collection(collection).where('motoboyCpf', '==', cpf).where('status', '==', status).limit(15).get());
    // Entrega ja entregue, esperando a loja aprovar: nao prende o motoboy em "Em atendimento".
    return snapshot.docs.filter(doc => !doc.data()?.conclusaoStatus).map(doc => `${kind}:${doc.id}`);
  }));
  return groups.flat();
}

const driverAvailabilitySocket = attachDriverAvailability(io, driverAvailability, {
  verifyDriver: getDriverWithProof,
  enabledCities: driverRideCities,
  loadJobs: loadDriverActiveJobs
});
const callPush = createCallPushDispatcher({
  expiry: driverCallExpiry,
  send: message => admin.messaging().sendEachForMulticast(message),
  changed: (kind, id, status) => driverAvailabilitySocket.offerChanged(kind, id, status)
});

// Planos ativados antes do espelho existir (ou enquanto ele falhava) entram na lista do dono.
async function backfillActivePlanActivations() {
  const now = Date.now();
  const today = todayKeySaoPaulo(new Date(now));
  const [daily, half] = await Promise.all([
    Promise.all([
      db.collection('empresas').where('planoDiarioAtivoDia', '==', today).limit(500).get(),
      db.collection('empresas').where('planoDiarioExpiraEmMs', '>', now).limit(500).get()
    ]).then(([legacy, timed]) => ({ docs: [...new Map([...legacy.docs, ...timed.docs].map((doc) => [doc.id, doc])).values()] })),
    db.collection('empresas').where('meioPeriodoExpiraEmMs', '>', now).limit(500).get()
  ]);
  const writes = [];
  const writer = { set: (ref, data, options) => writes.push(ref.set(data, options)) };
  for (const doc of daily.docs) {
    const activation = dailyPlanActivation(doc.data() || {}, now);
    if (!activation?.planDocId) continue;
    const planSnap = await db.collection('empresas').doc(doc.id).collection('planosDiarios').doc(activation.planDocId).get();
    if (!planSnap.exists || planSnap.data()?.status !== 'ativo') continue;
    const mirror = await planActivationRef(planActivationKey(doc.id, activation.planDocId)).get();
    if (mirror.exists) continue;
    const plan = planSnap.data() || {};
    mirrorPlanActivation(writer, doc.id, doc.data() || {}, activation.planDocId, { tipo: 'diario', dia: plan.dia || today, valor: plan.valor || DAILY_PLAN_PRICE, tipoEntrega: DAILY_PLAN_TYPE, ativadoEmMs: plan.ativadoEmMs || timestampMs(plan.ativadoEm) || now, expiraEmMs: activation.until });
  }
  for (const doc of half.docs) {
    const company = doc.data() || {};
    const planDocId = String(company.meioPeriodoAtivacaoId || '');
    if (!planDocId) continue;
    const mirror = await planActivationRef(planActivationKey(doc.id, planDocId)).get();
    if (mirror.exists) continue;
    const planSnap = await db.collection('empresas').doc(doc.id).collection('planosDiarios').doc(planDocId).get();
    const plan = planSnap.data() || {};
    mirrorPlanActivation(writer, doc.id, company, planDocId, { tipo: 'meio_periodo', dia: plan.dia || today, valor: plan.valor || HALF_PLAN_PRICE, tipoEntrega: HALF_PLAN_TYPE, ativadoEmMs: plan.ativadoEmMs || now, expiraEmMs: Number(company.meioPeriodoExpiraEmMs) });
  }
  await Promise.all(writes);
  return writes.length;
}

// Ao iniciar, volta a contar quem deixou Disponivel marcado (mesmo com o app fechado).
async function restoreDriverAvailability() {
  const snapshot = await db.collection('motoboys').where('disponivelApp', '==', true).limit(2000).get();
  let restored = 0;
  for (const doc of snapshot.docs) {
    const driver = doc.data() || {};
    if (driver.status === 'bloqueado' || !/^\d{11}$/.test(doc.id)) continue;
    driverAvailability.restore(doc.id, true, driverRideCities(driver), Number(driver.disponivelAppAtualizadoEmMs) || timestampMs(driver.disponivelAppAtualizadoEm));
    try {
      driverAvailability.initializeJobs(doc.id, await loadDriverActiveJobs(doc.id));
      restored += 1;
    } catch (error) {
      console.error('driver availability jobs restore failed', doc.id, error);
    }
  }
  driverAvailabilitySocket.publishAll();
  return restored;
}

app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) {
      callback(null, true);
      return;
    }
    callback(new Error('Origin not allowed'));
  }
}));
app.use(helmet());
app.use(express.json({ limit: '8mb' }));
app.use((req, res, next) => dbUsage.middleware(req, res, next));
app.use(['/api/support', '/api/admin/support', '/api/admin/support-automation'], (_req, res, next) => {
  res.set('cache-control', 'no-store, max-age=0');
  res.set('pragma', 'no-cache');
  next();
});
const ADMIN_PATH_COLLECTIONS = [[/^\/car\/rides\/([^/]+)/, 'corridasCarro'], [/^\/car\/drivers\/([^/]+)/, 'carroMotoristas'], [/^\/rides\/([^/]+)/, 'corridas'],
  [/^\/deliveries\/([^/]+)/, 'entregas'], [/^\/deposits\/([^/]+)/, 'depositos'], [/^\/drivers\/([^/]+)/, 'motoboys'], [/^\/companies\/(\d{10,14})/, 'empresas']];
app.use('/api/admin', (req, res, next) => {
  if (req.method !== 'GET') {
    res.on('finish', () => {
      if (res.statusCode >= 400) return;
      adminStateCache = null;
      // O painel rele so o documento que o dono alterou (1 leitura) na proxima carga.
      for (const [pattern, name] of ADMIN_PATH_COLLECTIONS) {
        const match = req.path.match(pattern);
        if (match) { markAdminRefetch(name, match[1]); break; }
      }
      if (/^\/companies\//.test(req.path)) { adminCollectionCache.delete('empresas'); adminCollectionCache.delete('recuperacoesSenhaEmpresa'); companySessionCache.clear(); }
      if (/^\/support/.test(req.path)) adminCollectionCache.delete('contasSuporte');
      // Motoboy aprovado/bloqueado: a lista de motoboys do app do cliente atualiza na hora.
      if (/^\/drivers\//.test(req.path)) publicDriversCache = null;
    });
  }
  next();
});
app.use('/api', (req, res, next) => {
  if (req.method === 'POST') {
    // Qualquer acao em corrida/entrega (pedir, aceitar, cancelar, finalizar...) zera a lista aberta.
    const caminho = req.originalUrl.split('?')[0];
    if (/^\/api\/(?:admin\/|support\/operations\/)?(rides|deliveries|corrida|entrega)(?:\/[^/]+\/(?:accept|cancel|client-cancel|late-cancel|wait-cancel|finish|force-finish|renew|cash-reported|pickup|arrived|notify-client))?\/?$/.test(caminho)
      || /^\/api\/companies\/me\/(deliveries|quick|lote|pedidos)/.test(caminho)) res.on('finish', () => { if (res.statusCode < 400) invalidateOpenJobs(); });
    const originalJson = res.json;
    res.json = function (body) {
      if (observeAvailabilityJob(driverAvailability, req.originalUrl, res.statusCode, body, onlyDigits(req.body?.driverCpf))) driverAvailabilitySocket.publishAll();
      const finishPath = req.originalUrl.split('?')[0];
      const rideFinished = res.statusCode < 300 && body?.ok === true && (finishPath.match(/^\/api\/(?:admin\/)?rides\/([^/]+)\/(?:finish|force-finish)$/) || finishPath.match(/^\/api\/support\/operations\/corrida\/([^/]+)\/finish$/));
      // Indique e ganhe: a primeira corrida finalizada do amigo vale a participacao.
      if (rideFinished) qualifyReferralFromRide(rideFinished[1]).catch((error) => console.error('referral qualify failed', error?.message));
      const offerDone = res.statusCode < 300 && body?.ok === true && req.originalUrl.split('?')[0].match(/^\/api\/(?:admin\/|companies\/me\/)?(rides|deliveries)\/([^/]+)\/(?:accept|cancel|client-cancel|force-finish)$/);
      if (offerDone) {
        offerAlerts.stop(offerDone[1], offerDone[2]);
        callPush.closed(offerDone[1], offerDone[2]).catch(error => console.error('call alert close failed', error?.message));
      }
      return originalJson.call(this, body);
    };
  }
  const operationalPath = /^\/(rides|deliveries)(?:\/[^/]+\/(?:renew|accept|pickup|cancel|client-cancel|finish))?$/;
  const ownerOperationalPath = /^\/admin\/(rides|deliveries)\/[^/]+\/(?:renew|cancel|force-finish)$/;
  const companyOperationalPath = /^\/companies\/exclusive-service$/;
  const notifiesSupport = req.method === 'POST' && (operationalPath.test(req.path) || ownerOperationalPath.test(req.path) || companyOperationalPath.test(req.path));
  if (notifiesSupport) {
    res.on('finish', () => {
      if (res.statusCode < 400) emitSupportOperationsRefresh();
    });
  }
  next();
});
morgan.token('safe-url', (req) => {
  try {
    const parsed = new URL(req.originalUrl || req.url, 'https://local.invalid');
    for (const key of ['captureKey', 'token', 'secret', 'code']) {
      if (parsed.searchParams.has(key)) parsed.searchParams.set(key, '[REDACTED]');
    }
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return String(req.path || '/');
  }
});
app.use(morgan(':method :safe-url :status :res[content-length] - :response-time ms'));
app.use(rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false
}));

const createRideLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'muitas_tentativas', message: 'Aguarde um pouco antes de pedir outra corrida.' }
});
// Chat e ligacao conferem o servidor a cada poucos segundos: limite proprio (o de pedir
// corrida, 8 por minuto, travava o chat depois de meio minuto aberto).
const rideChatLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'muitas_tentativas', message: 'Muitas mensagens seguidas. Aguarde alguns segundos.' }
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: { error: 'muitas_tentativas_login', message: 'Muitas tentativas. Aguarde 15 minutos antes de tentar novamente.' }
});

// Public aggregate only: served entirely from process memory, never from Firestore.
const availabilityLimiter = rateLimit({ windowMs: 60000, limit: 30, standardHeaders: true, legacyHeaders: false });
app.get('/api/drivers/availability', availabilityLimiter, (_req, res) => {
  res.set('cache-control', 'no-store');
  res.json(driverAvailability.publicCounts());
});

const customerOtpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 3,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'muitos_codigos', message: 'Aguarde 15 minutos antes de pedir outro codigo.' }
});

const integrationLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'muitas_tentativas_integracao', message: 'Integracao temporariamente limitada. Tente novamente em um minuto.' }
});

const mapLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 45,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'muitas_tentativas_mapa', message: 'Aguarde um pouco antes de consultar o mapa novamente.' }
});

async function mpFetch(path, { token, method = 'GET', body, headers = {} } = {}) {
  const response = await fetch(`${MP_API}${path}`, {
    method,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      ...headers
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data.message || data.error || `Mercado Pago error ${response.status}`;
    throw new Error(message);
  }
  return data;
}

async function createPaymentPreference(rideId, ride, driverCpf) {
  const driverSnap = await db.collection('motoboys').doc(driverCpf).get();
  const driver = driverSnap.data() || {};
  const sellerToken = driver.mercadoPago?.accessToken;
  if (!sellerToken) {
    const error = new Error('Motoboy ainda nao conectou Mercado Pago.');
    error.status = 409;
    error.code = 'motoboy_sem_mercado_pago';
    throw error;
  }

  const split = rideSplitAmounts(ride.valor, ride.km, timestampMs(ride.criadaEm));
  const { total, appFee, driverAmount } = split;
  // Taxa de corrida em dinheiro que o motoboy ainda deve: entra junto na taxa do app.
  const cobrancaDividaApp = debtCollectAmount(driver.dividaAppCentavos, total, appFee);

  const preference = await mpFetch('/checkout/preferences', {
    token: sellerToken,
    method: 'POST',
    body: {
      external_reference: rideId,
      marketplace_fee: money(appFee + cobrancaDividaApp),
      notification_url: mercadoPagoWebhookUrl({ rideId, driverCpf }),
      back_urls: {
        success: appUrl('/index.html?pagamento=ok'),
        failure: appUrl('/index.html?pagamento=erro'),
        pending: appUrl('/index.html?pagamento=pendente')
      },
      auto_return: 'approved',
      items: [{
        id: rideId,
        title: `Corrida MotoJa Conchal - ${ride.nome || 'cliente'}`,
        description: `${ride.origem || '-'} para ${ride.destino || '-'}`,
        quantity: 1,
        currency_id: 'BRL',
        unit_price: total
      }],
      metadata: {
        ride_id: rideId,
        driver_cpf: driverCpf,
        app_percent: split.appPercent,
        driver_percent: split.driverPercent,
        app_fee: appFee,
        driver_amount: driverAmount,
        cobranca_divida: cobrancaDividaApp
      }
    }
  });

  return {
    preferenceId: preference.id,
    initPoint: preference.init_point,
    sandboxInitPoint: preference.sandbox_init_point,
    total,
    appFee,
    driverAmount,
    cobrancaDividaApp
  };
}

async function createCarPaymentPreference(rideId, ride, driverCpf) {
  const driverSnap = await db.collection('motoboys').doc(driverCpf).get();
  const sellerToken = driverSnap.data()?.mercadoPago?.accessToken;
  if (!sellerToken) {
    const error = new Error('Conecte sua conta Mercado Pago antes de receber corridas de carro.');
    error.status = 409;
    error.code = 'motorista_sem_mercado_pago';
    throw error;
  }
  const split = carRideSplit(ride.valor);
  const reference = `car:${rideId}`;
  const preference = await mpFetch('/checkout/preferences', {
    token: sellerToken,
    method: 'POST',
    body: {
      external_reference: reference,
      marketplace_fee: split.appFee,
      notification_url: mercadoPagoWebhookUrl({ rideId: reference, driverCpf }),
      back_urls: {
        success: appUrl('/carroja/?pagamento=ok'),
        failure: appUrl('/carroja/?pagamento=erro'),
        pending: appUrl('/carroja/?pagamento=pendente')
      },
      auto_return: 'approved',
      items: [{
        id: reference,
        title: `Corrida Nexus CarroJa - ${ride.passageiroNome || 'passageiro'}`,
        description: `${ride.origemEncontrada || ride.origem || '-'} para ${ride.destinoEncontrado || ride.destino || '-'}`,
        quantity: 1,
        currency_id: 'BRL',
        unit_price: money(ride.valor)
      }],
      metadata: {
        payment_kind: 'car_ride', ride_id: reference, car_ride_id: rideId, driver_cpf: driverCpf,
        app_percent: split.appPercent, driver_percent: split.driverPercent,
        app_fee: split.appFee, driver_amount: split.driverAmount
      }
    }
  });
  return {
    preferenceId: preference.id, initPoint: preference.init_point,
    sandboxInitPoint: preference.sandbox_init_point, total: money(ride.valor),
    appFee: split.appFee, driverAmount: split.driverAmount
  };
}

async function createOwnerRidePaymentPreference(rideId, ride, driverCpf) {
  const split = rideSplitAmounts(ride.valor, ride.km, timestampMs(ride.criadaEm));
  const { total, appFee, driverAmount } = split;

  const preference = await mpFetch('/checkout/preferences', {
    token: requiredEnv('MP_OWNER_ACCESS_TOKEN'),
    method: 'POST',
    body: {
      external_reference: rideId,
      notification_url: mercadoPagoWebhookUrl({ rideId, receiver: 'owner' }),
      back_urls: {
        success: appUrl('/index.html?pagamento=ok'),
        failure: appUrl('/index.html?pagamento=erro'),
        pending: appUrl('/index.html?pagamento=pendente')
      },
      auto_return: 'approved',
      items: [{
        id: rideId,
        title: `Corrida MotoJa Conchal - ${ride.nome || 'cliente'}`,
        description: `${ride.origem || '-'} para ${ride.destino || '-'}`,
        quantity: 1,
        currency_id: 'BRL',
        unit_price: total
      }],
      metadata: {
        ride_id: rideId,
        driver_cpf: driverCpf,
        payment_kind: 'ride_owner_fallback',
        app_percent: split.appPercent,
        driver_percent: split.driverPercent,
        app_fee: appFee,
        driver_amount: driverAmount
      }
    }
  });

  return {
    preferenceId: preference.id,
    initPoint: preference.init_point,
    sandboxInitPoint: preference.sandbox_init_point,
    total,
    appFee,
    driverAmount,
    ownerFallback: true
  };
}

async function createPointPaymentOrder(rideId, ride, driverCpf) {
  const terminalId = String(process.env.MP_POINT_TERMINAL_ID || '').trim();
  if (!terminalId) {
    const error = new Error('Terminal Mercado Pago Point ainda nao configurado. Defina MP_POINT_TERMINAL_ID no Render.');
    error.status = 503;
    error.code = 'mp_point_terminal_missing';
    throw error;
  }

  const split = rideSplitAmounts(ride.valor, ride.km, timestampMs(ride.criadaEm));
  const externalReference = String(`ride_${rideId}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  const idempotencyKey = crypto.createHash('sha256')
    .update(`${externalReference}:${terminalId}:${money(ride.valor).toFixed(2)}`)
    .digest('hex');
  const order = await mpFetch('/v1/orders', {
    token: requiredEnv('MP_OWNER_ACCESS_TOKEN'),
    method: 'POST',
    headers: {
      'X-Idempotency-Key': idempotencyKey
    },
    body: {
      type: 'point',
      external_reference: externalReference,
      expiration_time: 'PT10M',
      transactions: {
        payments: [{
          amount: split.total.toFixed(2)
        }]
      },
      config: {
        point: {
          terminal_id: terminalId,
          print_on_terminal: 'no_ticket'
        },
        payment_method: {
          default_type: 'credit_card',
          installments_cost: 'seller'
        }
      },
      description: `Corrida MotoJa ${ride.nome || 'cliente'}`.slice(0, 120),
      metadata: {
        ride_id: rideId,
        driver_cpf: driverCpf,
        payment_kind: 'ride_point_tap',
        app_fee: split.appFee,
        driver_amount: split.driverAmount
      }
    }
  });

  return {
    orderId: order.id,
    externalReference,
    terminalId,
    status: order.status || 'created',
    statusDetail: order.status_detail || '',
    total: split.total,
    appFee: split.appFee,
    driverAmount: split.driverAmount
  };
}

function ridePaymentInstructions(ride) {
  return `Pague por este link Mercado Pago:\n${ride.pagamento.initPoint}\n\nDepois de pagar, envie o comprovante aqui. O app libera finalizar quando o Mercado Pago confirmar o pagamento aprovado.`;
}
async function createCompanyDepositPreference(depositId, deposit) {
  const total = money(deposit.valor);
  if (total < 10) {
    const error = new Error('Deposito minimo: R$ 10,00.');
    error.status = 400;
    error.code = 'valor_deposito_invalido';
    throw error;
  }

  const preference = await mpFetch('/checkout/preferences', {
    token: requiredEnv('MP_OWNER_ACCESS_TOKEN'),
    method: 'POST',
    body: {
      external_reference: `deposit:${depositId}`,
      notification_url: `${BACKEND_BASE_URL}/api/mercadopago/webhook`,
      back_urls: {
        success: appUrl(`/empresa.html?deposito=retorno&depositId=${encodeURIComponent(depositId)}`),
        failure: appUrl(`/empresa.html?deposito=retorno&depositId=${encodeURIComponent(depositId)}`),
        pending: appUrl(`/empresa.html?deposito=retorno&depositId=${encodeURIComponent(depositId)}`)
      },
      auto_return: 'approved',
      items: [{
        id: depositId,
        title: `Credito Nexus Entregas - ${deposit.empresa || 'empresa'}`,
        description: `Saldo pre-pago para entregas da empresa ${deposit.empresa || ''}`.trim(),
        quantity: 1,
        currency_id: 'BRL',
        unit_price: total
      }],
      metadata: {
        deposit_id: depositId,
        company_id: deposit.telefoneEmpresa,
        payment_kind: 'company_deposit'
      }
    }
  });

  return {
    preferenceId: preference.id,
    initPoint: preference.init_point,
    sandboxInitPoint: preference.sandbox_init_point,
    total
  };
}

async function applyCompanyDepositPayment(payment, depositId, paymentSource = 'owner') {
  assertDepositPayment(payment, depositId, paymentSource);
  const paymentStatus = String(payment.status || '');
      const depositRef = db.collection('depositos').doc(depositId);
      await db.runTransaction(async (tx) => {
        const depositSnap = await tx.get(depositRef);
        if (!depositSnap.exists) return;
        const deposit = depositSnap.data() || {};
        const companyRef = companyRefFromPhone(deposit.empresaId || deposit.telefoneEmpresa);
        if (!companyRef) return;
        assertDepositCompany(payment, deposit, companyRef.id);
        const usageRef = db.collection('mercadoPagoPagamentos').doc(hashSecret(String(payment.id)));
        const [usageSnap, companySnap] = await Promise.all([tx.get(usageRef), tx.get(companyRef)]);
        const expectedTarget = `deposit:${depositId}`;
        if (usageSnap.exists && usageSnap.data()?.target !== expectedTarget) {
          const error = new Error('Pagamento Mercado Pago ja vinculado a outra operacao.');
          error.status = 409;
          error.code = 'pagamento_mercadopago_reutilizado';
          throw error;
        }

        const alreadyCredited = !!deposit.aprovadoEm || deposit.status === 'aprovado';
        const wasReversed = !!deposit.creditoEstornadoEm;
        const valor = money(deposit.valor);
        const { totalPago, taxaMercadoPago, valorLiquido } = depositPaymentAmounts(payment);
        const amountMatches = Math.abs(totalPago - valor) <= 0.01;
        const reversalStatuses = new Set(['refunded', 'charged_back', 'cancelled']);

        const updateDeposit = {
          status: wasReversed
            ? 'credito_estornado'
            : alreadyCredited ? 'aprovado' : paymentStatus === 'approved' && amountMatches ? 'aprovado' : paymentStatus || 'aguardando_pagamento',
          mercadoPago: {
            ...(deposit.mercadoPago || {}),
            paymentId: String(payment.id),
            status: paymentStatus,
            statusDetail: payment.status_detail || null,
            totalPago, taxaMercadoPago, valorLiquido,
            atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
          },
          atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
        };

        if (reversalStatuses.has(paymentStatus) && alreadyCredited && !wasReversed) {
          const before = companyBalance(companySnap.exists ? companySnap.data() : {});
          const debit = money(deposit.valorCreditado || valorLiquido || valor);
          const afterSaldo = money(before.saldo - debit);
          tx.set(companyRef, {
            saldo: afterSaldo,
            reservado: before.reservado,
            bloqueioFinanceiro: afterSaldo < before.reservado,
            ultimoEstornoMercadoPagoEm: admin.firestore.FieldValue.serverTimestamp(),
            atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
          }, { merge: true });
          tx.set(ledgerRef(companyRef.id), {
            tipo: 'debito',
            origem: 'estorno_deposito_mercadopago',
            depositoId: depositId,
            paymentId: String(payment.id),
            valor: debit,
            saldoAntes: before.saldo,
            saldoDepois: afterSaldo,
            reservadoAntes: before.reservado,
            reservadoDepois: before.reservado,
            criadoEm: admin.firestore.FieldValue.serverTimestamp()
          });
          tx.set(usageRef, {
            target: expectedTarget,
            paymentId: String(payment.id),
            status: paymentStatus,
            atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
          }, { merge: true });
          tx.set(depositRef, {
            ...updateDeposit,
            status: 'credito_estornado',
            creditoEstornadoEm: admin.firestore.FieldValue.serverTimestamp(),
            valorEstornado: debit
          }, { merge: true });
          return;
        }

        if (alreadyCredited && !wasReversed && !reversalStatuses.has(paymentStatus) && paymentStatus !== 'approved') return;

        if (paymentStatus !== 'approved' || alreadyCredited || wasReversed) {
          tx.set(depositRef, updateDeposit, { merge: true });
          return;
        }

        if (!amountMatches) {
          tx.set(depositRef, {
            ...updateDeposit,
            status: 'pagamento_divergente',
            divergencia: {
              esperado: valor,
              recebido: totalPago,
              motivo: 'valor_pago_diferente_do_deposito'
            }
          }, { merge: true });
          return;
        }

        const before = companyBalance(companySnap.exists ? companySnap.data() : {});
        const afterSaldo = money(before.saldo + valorLiquido);
        tx.set(companyRef, {
          saldo: afterSaldo,
          reservado: before.reservado,
          pagamentoModo: 'mercadopago',
          ultimoDepositoMercadoPagoEm: admin.firestore.FieldValue.serverTimestamp(),
          atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
        tx.set(ledgerRef(companyRef.id), {
          tipo: 'credito',
          origem: 'deposito_mercadopago_aprovado',
          depositoId: depositRef.id,
          valor: valorLiquido,
          valorBruto: totalPago,
          taxaMercadoPago,
          saldoAntes: before.saldo,
          saldoDepois: afterSaldo,
          reservadoAntes: before.reservado,
          reservadoDepois: before.reservado,
          criadoEm: admin.firestore.FieldValue.serverTimestamp()
        });
        tx.set(usageRef, {
          target: expectedTarget,
          paymentId: String(payment.id),
          status: paymentStatus,
          criadoEm: admin.firestore.FieldValue.serverTimestamp(),
          atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
        tx.set(depositRef, {
          ...updateDeposit,
          aprovadoEm: admin.firestore.FieldValue.serverTimestamp(),
          aprovadoPor: 'mercadopago_webhook',
          valorCreditado: valorLiquido,
          valorBruto: totalPago,
          taxaMercadoPago
        }, { merge: true });
      });
}

async function getDriverWithMercadoPago(driverCpf) {
  const driverSnap = await db.collection('motoboys').doc(driverCpf).get();
  if (!driverSnap.exists) {
    const error = new Error('Motoboy nao cadastrado.');
    error.status = 404;
    error.code = 'motoboy_nao_cadastrado';
    throw error;
  }
  const driver = driverSnap.data();
  if (!driver.mercadoPago?.accessToken) {
    const error = new Error('Motoboy ainda nao conectou Mercado Pago.');
    error.status = 409;
    error.code = 'motoboy_sem_mercado_pago';
    throw error;
  }
  return driver;
}

// App Android nativo (Play Store): a chamada usa o canal "chamadas", criado pelo app
// com som proprio (res/raw/chamada) e prioridade maxima, para tocar com a tela bloqueada.
// Os celulares que usam o web app ignoram este bloco e seguem com o webpush.
function androidCallConfig(tag) {
  return {
    priority: 'high',
    ttl: 120000,
    notification: {
      channelId: 'chamadas',
      sound: 'chamada',
      tag,
      notificationPriority: 'PRIORITY_MAX',
      visibility: 'PUBLIC',
      defaultVibrateTimings: false,
      vibrateTimings: ['0.6s', '0.3s', '0.6s', '0.3s', '0.6s']
    }
  };
}

function rideOfferPush(rideId, ride, tokens, repeticao = 0) {
  const city = rideOperatingCity(ride);
  return {
    tokens,
    notification: {
      title: `${isStandaloneDelivery(ride) ? 'Nova entrega avulsa' : 'Nova corrida'} MotoJa ${rideCityLabel(city)}`,
      body: `${isStandaloneDelivery(ride) ? '📦 Leve a bag · ' : ''}${ride.nome || 'Cliente'} - você recebe ${driverGainText('corrida', ride)}`
    },
    webpush: {
      // Alta prioridade: o celular entrega na hora mesmo economizando bateria.
      headers: { Urgency: 'high', TTL: '120' },
      fcmOptions: {
        link: appUrl('/motoboy.html')
      }
    },
    android: androidCallConfig(`corrida_${rideId}`),
    apns: iosAlert(`corrida_${rideId}`),
    data: {
      rideId,
      tipo: 'nova_corrida',
      cidadeOperacao: city,
      repeticao: String(repeticao)
    }
  };
}

// App Android com alerta continuo (toca "MotoJa, bora rodar" ate alguem aceitar): a chamada
// so vai para quem esta Disponivel e livre. Mandar para quem esta Indisponivel nao mostra nada
// no celular, e o Android passa a atrasar as mensagens urgentes do app (ai ele deixa de tocar
// com a tela apagada). Celulares pelo link ou com app antigo continuam recebendo como antes.
function nativeAlertToken(info) {
  return info?.plataforma === 'android_nativo' && Number(info?.callAlertVersion) === 1;
}
function driverReadyForCall(cpf) {
  const presence = driverAvailability.state(cpf);
  return presence.desired && !presence.busy;
}

// Tokens de quem escolheu Disponivel e nao esta em servico.
async function availableDriverTokens(accepts = () => true) {
  const drivers = await activeDriverDocs();
  const tokens = [];
  drivers.forEach((doc) => {
    const presence = driverAvailability.state(doc.id);
    const data = doc.data();
    if (!presence.desired || presence.busy || !accepts(data)) return;
    Object.entries(data.fcmTokens || {}).forEach(([token, info]) => {
      callPush.remember(token, info);
      if (info?.ativo !== false) tokens.push(token);
    });
  });
  return tokens;
}

async function repeatRideAlert(rideId, ride, count) {
  const city = rideOperatingCity(ride);
  const tokens = await availableDriverTokens((data) => driverWantsRide(data, ride));
  if (tokens.length) await callPush.offer(rideOfferPush(rideId, ride, tokens, count), { kind: 'rides', id: rideId, job: ride });
}

// Quem escolheu Disponivel e nao esta em servico recebe a chamada tambem no Telegram.
function telegramReadyDrivers(docs, accepts = () => true) {
  return docs.filter((doc) => {
    const presence = driverAvailability.state(doc.id);
    return doc.data()?.telegramChatId && presence.desired && !presence.busy && accepts(doc.data() || {});
  });
}

// Avisos para motoboys (grupos do WhatsApp e do Telegram, Telegram particular e notificacao do
// celular) mostram so o que o motoboy ganha. O valor cobrado do cliente e a taxa do app ficam no
// app do cliente/empresa e no painel do dono.
function driverGainText(kind, job = {}) {
  const amount = kind === 'entrega' || kind === 'entregas'
    ? deliverySplit(job).driverAmount
    : rideSplitAmounts(job.valor, job.km, timestampMs(job.criadaEm)).driverAmount;
  return money(amount).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function telegramOfferText(kind, job = {}) {
  const value = `você recebe ${driverGainText(kind, job)}`;
  const link = process.env.APP_BASE_URL ? appUrl(kind === 'entrega' ? '/motoboy.html?aba=entregas' : '/motoboy.html') : `https://nexusmotoja.com.br/motoboy.html${kind === 'entrega' ? '?aba=entregas' : ''}`;
  const lines = kind === 'entrega'
    ? [`📦 NOVA ENTREGA MotoJá — ${value}`, `Empresa: ${job.empresa || '-'}`, job.entregaNaNota ? `Lote de ${job.paradas || 1} entregas` : `Bairro/destino: ${String(job.entrega || '-').slice(0, 80)}`]
    : isStandaloneDelivery(job)
      ? [`📦 NOVA ENTREGA AVULSA MotoJá ${rideCityLabel(rideOperatingCity(job))} — ${value}`, 'Leve a bag 🎒', `Levar: ${String(job.itemEntrega || 'encomenda').slice(0, 60)}`, `Buscar em: ${String(job.origem || '-').slice(0, 80)}`, `Entregar em: ${String(job.destino || '-').slice(0, 80)}`]
      : [`🏍️ NOVA CORRIDA MotoJá ${rideCityLabel(rideOperatingCity(job))} — ${value}`, `Saída: ${String(job.origem || '-').slice(0, 80)}`, `Destino: ${String(job.destino || '-').slice(0, 80)}`];
  return [...lines, '', `Quem aceitar primeiro leva. Abra o app:\n${link}`].join('\n');
}

// As chamadas vao para o grupo do Telegram de cada cidade (comunidade dos motoboys).
// O aviso individual no Telegram fica desligado; TELEGRAM_DM_OFFERS=true religa.
function telegramOfferInBackground(docs, text) {
  if (process.env.TELEGRAM_DM_OFFERS !== 'true') return;
  if (!docs.length) return;
  driverTelegram.notifyDrivers(docs, text).catch((error) => console.error('telegram dm failed', error?.message));
}

async function notifyDriversAboutRide(rideId, ride) {
  invalidateOpenJobs();
  const drivers = await activeDriverDocs();
  const tokens = [];
  const city = rideOperatingCity(ride);
  telegramOfferInBackground(telegramReadyDrivers(drivers.docs || [], (data) => driverWantsRide(data, ride)), telegramOfferText('corrida', ride));

  // Para o painel do dono saber por que ninguem pegou: quantos atendem a cidade e
  // quantos estavam Disponiveis (e livres) quando a chamada saiu.
  let naCidade = 0;
  let disponiveis = 0;
  drivers.forEach((doc) => {
    const data = doc.data();
    if (!driverWantsRide(data, ride)) return;
    naCidade += 1;
    const saved = data.fcmTokens || {};
    const ready = driverReadyForCall(doc.id);
    if (ready) disponiveis += 1;
    Object.entries(saved).forEach(([token, info]) => {
      callPush.remember(token, info);
      if (info?.ativo !== false && (ready || !nativeAlertToken(info))) tokens.push(token);
    });
  });

  if (!tokens.length) return { sent: 0, failed: 0, cidade: city, naCidade, disponiveis };

  const response = await callPush.offer(rideOfferPush(rideId, ride, tokens), { kind: 'rides', id: rideId, job: ride });
  offerAlerts.start('rides', rideId);

  return {
    sent: response.successCount,
    failed: response.failureCount,
    cidade: city, naCidade, disponiveis
  };
}

// Guarda na corrida o resultado do aviso (1 gravacao por chamada), para o dono ver.
function saveRideDispatch(rideRef, push = {}, telegram = {}) {
  return rideRef.set({ avisoMotoboys: {
    cidade: push.cidade || '', naCidade: Number(push.naCidade || 0), disponiveis: Number(push.disponiveis || 0),
    pushEnviados: Number(push.sent || 0), telegram: telegram?.sent === true || Number(telegram?.sent || 0) > 0, emMs: Date.now()
  } }, { merge: true }).catch((error) => console.error('ride dispatch save failed', rideRef.id, error?.message));
}

// Horarios de Sao Paulo. O lembrete sai uma vez por dia em cada janela, mesmo que o servidor acorde atrasado.
const CUSTOMER_REMINDER_SLOTS = [
  { time: '06:40', body: 'Vai sair hoje? Chame sua MotoJa em poucos segundos.' },
  { time: '11:30', body: 'Hora do almoco! Precisa ir ou buscar algo? Chame sua MotoJa.' },
  { time: '16:50', body: 'Precisa de mototaxi em Conchal? A MotoJa esta online.' }
];
const CUSTOMER_REMINDER_WINDOW_MIN = 60;

function minutesOfDay(time) {
  const [hour, minute] = String(time).split(':').map(Number);
  return hour * 60 + minute;
}

async function notifyCustomersRideReminder(slot) {
  // Economia do banco: le so quem ativou o lembrete (antes lia todos os clientes, 3x por dia).
  let customers = await db.collection('clientes').where('temLembrete', '==', true).limit(1000).get();
  // A varredura de todos os clientes (cadastros antigos sem a marca) roda uma vez so, nao todo dia.
  const migracao = customers.empty ? db.collection('sistema').doc('lembreteClientesMarcados') : null;
  if (migracao && (await migracao.get()).exists) return { sent: 0, failed: 0 };
  if (customers.empty) {
    // Cadastros antigos sem a marca: varre uma vez e marca quem tem lembrete.
    customers = await db.collection('clientes').limit(1000).get();
    const batch = db.batch();
    let marcados = 0;
    customers.forEach((doc) => {
      const temToken = Object.values(doc.data()?.fcmTokens || {}).some((info) => info?.tipo === 'cliente_lembrete' && info?.ativo !== false);
      if (temToken && marcados < 450) { batch.set(doc.ref, { temLembrete: true }, { merge: true }); marcados += 1; }
    });
    if (marcados) await batch.commit().catch((error) => console.error('reminder flag migration failed', error?.message));
    await migracao.set({ feitoEmMs: Date.now(), marcados }).catch(() => {});
  }
  const tokens = [];

  customers.forEach((doc) => {
    const data = doc.data() || {};
    const saved = data.fcmTokens || {};
    Object.entries(saved).forEach(([token, info]) => {
      if (info?.ativo !== false && info?.tipo === 'cliente_lembrete') tokens.push(token);
    });
  });

  if (!tokens.length) return { sent: 0, failed: 0 };

  const reminder = CUSTOMER_REMINDER_SLOTS.find((item) => item.time === slot) || CUSTOMER_REMINDER_SLOTS[0];
  const response = await admin.messaging().sendEachForMulticast({
    tokens,
    notification: {
      title: 'MotoJa Conchal',
      body: reminder.body
    },
    webpush: {
      headers: {
        Urgency: 'high'
      },
      fcmOptions: {
        link: appUrl('/index.html')
      },
      notification: {
        icon: appUrl('/nexus-motoja-icon-192.png'),
        badge: appUrl('/nexus-motoja-icon-192.png'),
        tag: 'cliente_lembrete_' + slot.replace(':', ''),
        renotify: true,
        requireInteraction: true,
        vibrate: [180, 80, 180]
      }
    },
    data: {
      tipo: 'cliente_lembrete',
      slot
    }
  });

  return {
    sent: response.successCount,
    failed: response.failureCount
  };
}

function saoPauloDateTimeParts(date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(date).filter((p) => p.type !== 'literal').map((p) => [p.type, p.value]));
  return {
    day: parts.year + '-' + parts.month + '-' + parts.day,
    time: parts.hour + ':' + parts.minute
  };
}

const customerReminderDone = new Set();
async function runCustomerReminderTick(date = new Date()) {
  const { day, time: now } = saoPauloDateTimeParts(date);
  const nowMin = minutesOfDay(now);
  const slot = CUSTOMER_REMINDER_SLOTS.find((item) => {
    const start = minutesOfDay(item.time);
    return nowMin >= start && nowMin < start + CUSTOMER_REMINDER_WINDOW_MIN;
  });
  if (!slot) return;
  const time = slot.time;

  const markerKey = 'cliente_lembrete_' + day + '_' + time.replace(':', '');
  if (customerReminderDone.has(markerKey)) return;
  const markerRef = db.collection('sistema').doc(markerKey);
  let shouldSend = false;
  await db.runTransaction(async (tx) => {
    const marker = await tx.get(markerRef);
    if (marker.exists) return;
    tx.set(markerRef, {
      day,
      time,
      criadoEm: admin.firestore.FieldValue.serverTimestamp()
    });
    shouldSend = true;
  });
  customerReminderDone.add(markerKey);
  if (customerReminderDone.size > 50) customerReminderDone.delete(customerReminderDone.values().next().value);
  if (!shouldSend) return;

  const result = await notifyCustomersRideReminder(time);
  await markerRef.set({
    ...result,
    enviadoEm: admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true });
}

function deliveryOfferPush(deliveryId, delivery, tokens, title, repeticao = 0) {
  const body = `${delivery.empresa || 'Empresa'}${delivery.entregaNaNota ? ` — lote de ${delivery.paradas} entregas, enderecos nas notas` : ''} - você recebe ${driverGainText('entrega', delivery)}`;
  return {
    tokens,
    notification: { title, body },
    webpush: { headers: { Urgency: 'high', TTL: '120' }, fcmOptions: { link: appUrl('/motoboy.html?aba=entregas') } },
    android: androidCallConfig(`entrega_${deliveryId}`),
    apns: iosAlert(`entrega_${deliveryId}`),
    data: { deliveryId, tipo: 'nova_entrega', repeticao: String(repeticao) }
  };
}

async function repeatDeliveryAlert(deliveryId, delivery, count) {
  if (onlyDigits(delivery.motoboyExclusivoCpf).length === 11) return;
  const city = deliveryOperatingCity(delivery);
  const tokens = await availableDriverTokens((data) => driverWantsDeliveryIn(data, city));
  if (tokens.length) await callPush.offer(deliveryOfferPush(deliveryId, delivery, tokens, 'Nova entrega Nexus MotoJa', count), { kind: 'deliveries', id: deliveryId, job: delivery });
}

async function notifyDriversAboutDelivery(deliveryId, delivery, { onlyReserved = false } = {}) {
  invalidateOpenJobs();
  // Entrega do plano com motoboy fixo: o push vai para todos (mostra que tem
  // movimento), mas so ele ve e pega; para ele o aviso diz que a entrega ja e dele.
  const reservedCpf = onlyDigits(delivery.motoboyExclusivoCpf);
  const reserved = reservedCpf.length === 11;
  const reservedDriver = reserved ? (liveJobs.listening('motoboys') && liveJobs.doc('motoboys', reservedCpf)) || await db.collection('motoboys').doc(reservedCpf).get() : null;
  const drivers = onlyReserved ? [] : (await activeDriverDocs()).docs || [];
  const tokens = [];
  const reservedTokens = [];
  const collect = (doc, list, onlyReady = false) => {
    const ready = !onlyReady || driverReadyForCall(doc.id);
    Object.entries(doc.data()?.fcmTokens || {}).forEach(([token, info]) => {
      callPush.remember(token, info);
      if (info?.ativo !== false && (ready || !nativeAlertToken(info))) list.push(token);
    });
  };
  const city = deliveryOperatingCity(delivery);
  const inCity = (data) => driverWantsDeliveryIn(data, city);
  drivers.forEach((doc) => { if ((!reserved || doc.id !== reservedCpf) && inCity(doc.data() || {})) collect(doc, tokens, true); });
  if (reservedDriver?.exists && reservedDriver.data()?.status !== 'bloqueado') collect(reservedDriver, reservedTokens);
  // Telegram: entrega aberta vai para quem esta Disponivel; a do plano so para o dono dela.
  if (reserved) {
    if (reservedDriver?.exists && reservedDriver.data()?.status !== 'bloqueado') telegramOfferInBackground([reservedDriver], `✅ Entrega do plano já é sua — ${delivery.empresa || 'Empresa'}.\nAbra o app MotoJá para ver os detalhes.`);
  } else {
    telegramOfferInBackground(telegramReadyDrivers(drivers, inCity), telegramOfferText('entrega', delivery));
  }

  const send = (list, title) => (list.length
    ? callPush.offer(deliveryOfferPush(deliveryId, delivery, list, title), { kind: 'deliveries', id: deliveryId, job: delivery, ring: !reserved })
    : Promise.resolve({ successCount: 0, failureCount: 0 }));
  const responses = await Promise.all([
    send(tokens, 'Nova entrega Nexus MotoJa'),
    send(reservedTokens, 'Entrega do plano ja e sua')
  ]);
  // Entrega do plano ja tem dono: so as entregas abertas ficam apitando.
  if (!reserved && tokens.length) offerAlerts.start('deliveries', deliveryId);

  return {
    sent: responses.reduce((total, response) => total + response.successCount, 0),
    failed: responses.reduce((total, response) => total + response.failureCount, 0)
  };
}

// Entrega do plano com motoboy fixo: o servidor aceita no nome dele, avisa no
// WhatsApp dele e nos grupos (Telegram e WhatsApp, para mostrar o movimento) e
// finaliza sozinho 1 minuto depois. O ganho entra em Ver ganhos como qualquer
// entrega finalizada.
const PLAN_AUTO_FINISH_MS = 60 * 1000;
const planAutoFinishTimers = new Map();
const planAutoFinishRunning = new Set();

function planDeliveryLines(delivery = {}, { telefone = true } = {}) {
  const extras = Array.isArray(delivery.pontosExtras) ? delivery.pontosExtras : [];
  return [
    `Retirada: ${delivery.retirada || '-'}`,
    delivery.entregaNaNota ? `Lote de ${delivery.paradas || 1} entregas: enderecos nas notas` : `Entrega: ${delivery.entrega || '-'}`,
    ...extras.map((point) => `Ponto ${point.ordem || ''}: ${point.digitado || '-'}${point.recebedor ? ` (recebe ${point.recebedor})` : ''}`),
    delivery.recebedor ? `Recebe: ${delivery.recebedor}` : '',
    telefone && delivery.telefoneRecebedor ? `WhatsApp recebedor: ${delivery.telefoneRecebedor}` : '',
    delivery.descricao ? `Pedido: ${delivery.descricao}` : '',
    delivery.observacao ? `Obs: ${delivery.observacao}` : ''
  ].filter(Boolean);
}

async function notifyTelegramAboutPlanDelivery(deliveryId, delivery) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = telegramGroupChat(deliveryOperatingCity(delivery));
  if (!token || !chatId) return { sent: false, skipped: true };
  const ganho = deliverySplit(delivery).driverAmount.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  const message = [
    '<b>ENTREGA DO PLANO — JA TEM MOTOBOY</b>',
    '',
    `<b>Empresa:</b> ${escapeTelegram(delivery.empresa || '-')}`,
    `<b>Motoboy fixo do plano:</b> ${escapeTelegram(delivery.motoboy || '-')}`,
    `<b>Ganho do motoboy:</b> ${escapeTelegram(ganho)}`,
    ...planDeliveryLines(delivery, { telefone: false }).map(escapeTelegram),
    '',
    'Ja foi aceita automaticamente por ele e finaliza sozinha em 1 minuto. Nao precisa aceitar.',
    '',
    `Codigo: <code>${escapeTelegram(deliveryId)}</code>`
  ].join('\n');
  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: message, parse_mode: 'HTML', disable_web_page_preview: true }),
    signal: AbortSignal.timeout(10000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.description || `Telegram error ${response.status}`);
  return { sent: true, messageId: data.result?.message_id || null };
}

async function notifyWhatsappGroupAboutPlanDelivery(deliveryId, delivery) {
  const settings = await supportAutomation.config();
  if (!settings.enabled || !settings.groupAlerts || !settings.driverGroupJid) return { sent: false, skipped: true };
  const value = driverGainText('entrega', delivery);
  const text = [
    'NOVA ENTREGA NEXUS MOTOJÁ — PLANO',
    `Entrega do plano da ${delivery.empresa || 'empresa'}: o motoboy recebe ${value}.`,
    `Já ficou com o motoboy fixo do plano: ${delivery.motoboy || '-'}. Não precisa aceitar.`,
    'Fique disponível no app para pegar as próximas.',
    `Código: ${deliveryId}`
  ].join('\n');
  return sendEvolutionGroupMessage(settings.driverGroupJid, text);
}

async function notifyPlanDriverWhatsapp(deliveryId, delivery) {
  const phone = onlyDigits(delivery.motoboyTelefone);
  if (phone.length !== 10 && phone.length !== 11) return { sent: false, reason: 'motoboy_sem_telefone' };
  const ganho = deliverySplit(delivery).driverAmount.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  const text = [
    `Ola, ${delivery.motoboy || 'motoboy'}! Chegou entrega do plano da ${delivery.empresa || 'empresa'} e ela ja e sua (aceite automatico).`,
    '',
    ...planDeliveryLines(delivery),
    `Seu ganho: ${ganho}`,
    '',
    'Ela finaliza sozinha em 1 minuto e o valor entra em Ver ganhos. E so fazer a entrega.',
    `Codigo: ${deliveryId}`
  ].join('\n');
  return sendEvolutionText(`55${phone}`, text);
}

async function autoAcceptPlanDelivery(deliveryId) {
  const deliveryRef = db.collection('entregas').doc(String(deliveryId || ''));
  let accepted = null;
  let reason = '';
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(deliveryRef);
    const delivery = snap.exists ? snap.data() || {} : null;
    const cpf = onlyDigits(delivery?.motoboyExclusivoCpf);
    if (!delivery || delivery.status !== 'pendente' || cpf.length !== 11) { reason = 'entrega_nao_pendente'; return; }
    const driverSnap = await tx.get(db.collection('motoboys').doc(cpf));
    const driver = driverSnap.exists ? driverSnap.data() || {} : null;
    if (!driver || driver.status === 'bloqueado') { reason = 'motoboy_do_plano_indisponivel'; return; }
    const fields = {
      status: 'aceita',
      motoboy: driver.nome || delivery.motoboyExclusivoNome || '',
      motoboyCpf: cpf,
      motoboyCnh: driver.cnh || '',
      motoboyTelefone: driver.telefone || '',
      motoboyFoto: driver.fotoMotoboy || '',
      aceiteAutomaticoPlano: true,
      autoFinalizarEmMs: Date.now() + PLAN_AUTO_FINISH_MS
    };
    tx.update(deliveryRef, {
      ...fields,
      aceitaEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    });
    accepted = { ...delivery, ...fields };
  });
  if (!accepted) return { accepted: false, reason };

  adminStateCache = null;
  emitDeliveryTracking(accepted.empresaId || accepted.telefoneEmpresa, { deliveryId: deliveryRef.id, status: 'aceita', rastreamentoAtivo: false });
  schedulePlanAutoFinish(deliveryRef.id, PLAN_AUTO_FINISH_MS);
  const failed = (label) => (error) => {
    console.error(label, deliveryRef.id, error);
    return { sent: false, failed: true };
  };
  const [telegram, whatsapp, whatsappGroup] = await Promise.all([
    notifyTelegramAboutPlanDelivery(deliveryRef.id, accepted).catch(failed('telegram plan delivery notify failed')),
    notifyPlanDriverWhatsapp(deliveryRef.id, accepted).catch(failed('whatsapp plan driver notify failed')),
    notifyWhatsappGroupAboutPlanDelivery(deliveryRef.id, accepted).catch(failed('whatsapp group plan delivery notify failed'))
  ]);
  return { accepted: true, telegram, whatsapp, whatsappGroup, delivery: accepted };
}

function schedulePlanAutoFinish(deliveryId, delayMs) {
  clearTimeout(planAutoFinishTimers.get(deliveryId));
  const timer = setTimeout(() => autoFinishPlanDelivery(deliveryId), Math.max(0, delayMs));
  timer.unref?.();
  planAutoFinishTimers.set(deliveryId, timer);
}

async function autoFinishPlanDelivery(deliveryId) {
  clearTimeout(planAutoFinishTimers.get(deliveryId));
  planAutoFinishTimers.delete(deliveryId);
  if (planAutoFinishRunning.has(deliveryId)) return null;
  planAutoFinishRunning.add(deliveryId);
  const ref = db.collection('entregas').doc(deliveryId);
  try {
    const snap = await ref.get();
    const delivery = snap.exists ? snap.data() || {} : null;
    if (!delivery) return null;
    if (!['aceita', 'retirada'].includes(delivery.status) || delivery.aceiteAutomaticoPlano !== true) {
      // Cancelada ou ja finalizada: so tira da fila.
      if (delivery.autoFinalizarEmMs) await ref.set({ autoFinalizarEmMs: admin.firestore.FieldValue.delete() }, { merge: true });
      return null;
    }
    const result = await finishCompanyDelivery(ref, onlyDigits(delivery.motoboyCpf), { confirmarLoteEntregue: true }, '', { planAuto: true });
    emitDeliveryTracking(delivery.empresaId || delivery.telefoneEmpresa, { deliveryId, status: result.status, rastreamentoAtivo: false });
    adminStateCache = null;
    return result;
  } catch (error) {
    // Nao fica tentando para sempre: a entrega volta para o fluxo normal do motoboy.
    console.error('plan auto finish failed', deliveryId, error);
    await ref.set({ autoFinalizarEmMs: admin.firestore.FieldValue.delete(), autoFinalizarErro: cleanText(error.message || 'erro', 200) }, { merge: true }).catch(() => {});
    return null;
  } finally {
    planAutoFinishRunning.delete(deliveryId);
  }
}

// Depois de reiniciar o servidor os timers somem: a varredura finaliza as que venceram.
let planAutoFinishQueriedAt = 0;
async function runPlanAutoFinishTick(now = Date.now()) {
  // Economia: com o espelho ao vivo, procura na memoria; consulta o banco so a cada 30 min
  // (rede de seguranca para entrega que saiu do andamento com a marca ainda gravada).
  const useMirror = liveJobs.ready('entregas') && now - planAutoFinishQueriedAt < 30 * 60 * 1000;
  if (!useMirror) planAutoFinishQueriedAt = now;
  const due = useMirror
    ? { docs: liveJobs.docs('entregas', (job) => Number(job.autoFinalizarEmMs || 0) > 0 && Number(job.autoFinalizarEmMs) <= now).slice(0, 50) }
    : await db.collection('entregas').where('autoFinalizarEmMs', '<=', now).limit(50).get();
  for (const doc of due.docs) {
    if (!planAutoFinishTimers.has(doc.id)) await autoFinishPlanDelivery(doc.id);
  }
  return due.docs.length;
}

// Link de acompanhamento que vai no WhatsApp do cliente: abre no site da MotoJa
// (nao no endereco do servidor) e leva uma chave da corrida, porque quem abre pelo
// WhatsApp nao esta no mesmo aparelho/conta que pediu.
function rideLinkToken(rideId) {
  return hashSecret(`acompanhar:${rideId}:${process.env.DATA_ENCRYPTION_KEY || ownerPasswordValue() || BACKEND_BASE_URL}`).slice(0, 32);
}

function rideTrackingUrl(rideId) {
  const base = process.env.APP_BASE_URL ? appUrl('/acompanhar.html') : 'https://nexusmotoja.com.br/acompanhar.html';
  return `${base}?c=${encodeURIComponent(rideId)}&t=${rideLinkToken(rideId)}`;
}

function clientWhatsappNumber(ride = {}) {
  const phone = onlyDigits(ride.telefoneCliente);
  return phone.length === 10 || phone.length === 11 ? `55${phone}` : '';
}

// Enviado pelo WhatsApp da MotoJa no aceite: o cliente recebe o motoboy e o link
// de pagamento mesmo que o motoboy nao aperte "Avisar cliente".
function rideAcceptedClientMessage(rideId, ride = {}) {
  const valor = money(ride.valor).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  const driverUrl = rideTrackingUrl(rideId);
  const standalone = isStandaloneDelivery(ride);
  const rota = standalone
    ? `Buscar em: ${ride.origem || '-'}\nEntregar em: ${ride.destino || '-'}\nQuem recebe: ${ride.nomeRecebedor || '-'}`
    : `Origem: ${ride.origem || '-'}\nDestino: ${ride.destino || '-'}`;
  const codigo = standalone && ride.codigoEntrega
    ? `\n\nCodigo de entrega: ${ride.codigoEntrega}. Passe o codigo para quem recebe; o motoboy so finaliza com ele.`
    : '';
  return `Ola, ${ride.nome || 'cliente'}! O motoboy ${ride.motoboy || 'MotoJa Conchal'} aceitou ${standalone ? 'a sua entrega' : 'a sua corrida'} pela Nexus MotoJa e esta indo ate voce.\n\nValor: ${valor}\n${rota}${driverUrl ? `\n\nAcompanhe o motoboy:\n${driverUrl}` : ''}${codigo}\n\n${ridePaymentInstructions(ride)}`;
}

async function notifyClientRideAccepted(rideRef, ride = {}) {
  const number = clientWhatsappNumber(ride);
  let result;
  if (!ride.pagamento?.initPoint) result = { sent: false, reason: 'sem_link_pagamento' };
  else if (!number) result = { sent: false, reason: 'telefone_cliente_invalido' };
  else {
    result = await Promise.race([
      sendEvolutionText(number, rideAcceptedClientMessage(rideRef.id, ride)),
      new Promise((resolve) => setTimeout(() => resolve({ sent: false, reason: 'timeout' }), 15000))
    ]).catch((error) => ({ sent: false, reason: error.code || error.message || 'envio_falhou' }));
  }
  // So marca se a corrida ainda esta com o mesmo motoboy.
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(rideRef);
    const current = snap.data() || {};
    if (!snap.exists || current.status !== 'aceita' || onlyDigits(current.motoboyCpf) !== onlyDigits(ride.motoboyCpf)) return;
    tx.update(rideRef, {
      clienteAvisoAutomatico: { enviado: !!result?.sent, motivo: result?.sent ? '' : String(result?.reason || ''), emMs: Date.now() }
    });
  });
  return result;
}

// Entrega avulsa do mototaxi: quem recebe ganha o codigo de entrega assim que o motoboy aceita.
async function notifyStandaloneRecipientCode(ride = {}) {
  if (!isStandaloneDelivery(ride) || !ride.telefoneRecebedor || !ride.codigoEntrega) return { sent: false, skipped: true };
  const message = `Ola, ${ride.nomeRecebedor || 'tudo bem'}! ${ride.nome || 'Alguem'} enviou uma entrega para voce pela Nexus MotoJa: ${ride.itemEntrega || 'encomenda'}.\n\nO motoboy ${ride.motoboy || 'MotoJa'} ja esta a caminho.\n\nSeu codigo de entrega e ${ride.codigoEntrega}. Passe o codigo para o motoboy somente quando receber a encomenda.`;
  return sendEvolutionText(`55${onlyDigits(ride.telefoneRecebedor)}`, message);
}

async function notifyClientRideReopened(ride = {}) {
  const number = clientWhatsappNumber(ride);
  if (!number) return { sent: false, reason: 'telefone_cliente_invalido' };
  const text = `Ola, ${ride.nome || 'cliente'}. O motoboy ${ride.motoboy || 'MotoJa'} nao confirmou a saida pelo app, entao estamos procurando outro motoboy para voce.\n\nSe ele ja estiver com voce, pague pelo link que enviamos antes, para a corrida ficar registrada.`;
  return sendEvolutionText(number, text);
}

async function cleanupRides() {
  const now = Date.now();
  const batch = db.batch();
  let updated = 0;
  let batchUpdated = 0;
  const releasedAvailabilityRides = [];
  const lateNoticeRides = [];

  const pending = await activeJobsSnapshot('corridas', (job) => job.status === 'pendente',
    () => db.collection('corridas').where('status', '==', 'pendente').get());
  pending.forEach((doc) => {
    const data = doc.data();
    // Corrida que voltou a procurar motoboy ganha o prazo de novo a partir da reabertura.
    const createdAt = Math.max(timestampMs(data.criadaEm), timestampMs(data.reabertaEm));
    if (createdAt && now - createdAt > RIDE_EXPIRE_MS) {
      batch.update(doc.ref, {
        status: 'expirada',
        expiradaEm: admin.firestore.FieldValue.serverTimestamp(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      });
      updated += 1;
      batchUpdated += 1;
    }
  });

  const accepted = await activeJobsSnapshot('corridas', (job) => job.status === 'aceita',
    () => db.collection('corridas').where('status', '==', 'aceita').get());
  accepted.forEach((doc) => {
    const data = doc.data();
    const acceptedAt = timestampMs(data.aceitaEm);
    const createdAt = timestampMs(data.criadaEm);
    if ((createdAt && now - createdAt > 24 * 60 * 60 * 1000) || (acceptedAt && now - acceptedAt > 24 * 60 * 60 * 1000)) {
      batch.update(doc.ref, {
        status: 'finalizada_por_inatividade',
        rastreamentoAtivo: false,
        motoboyLocalizacao: admin.firestore.FieldValue.delete(),
        localizacaoAtualizadaEm: admin.firestore.FieldValue.delete(),
        motivoFinalizacaoManual: 'Encerrada automaticamente por inatividade (> 24h)',
        finalizadaEm: admin.firestore.FieldValue.serverTimestamp(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      });
      releasedAvailabilityRides.push(doc.id);
      updated += 1;
      batchUpdated += 1;
      return;
    }
    if (acceptedAt && !data.clienteAvisadoEm && now - acceptedAt > ACCEPTED_NOTICE_MS) {
      lateNoticeRides.push(doc.ref);
    }
  });

  // Reabre em transacao, conferindo de novo: se o motoboy avisou o cliente (ou a
  // corrida mudou) depois da leitura acima, ela continua com ele.
  for (const rideRef of lateNoticeRides) {
    let reopenedRide = null;
    const reopened = await db.runTransaction(async (tx) => {
      const snap = await tx.get(rideRef);
      const data = snap.data() || {};
      const acceptedAt = timestampMs(data.aceitaEm);
      if (!snap.exists || data.status !== 'aceita' || data.clienteAvisadoEm || !acceptedAt || Date.now() - acceptedAt <= ACCEPTED_NOTICE_MS) return false;
      // O cliente ja recebeu o link de pagamento no aceite: ele continua valendo.
      const clienteRecebeuLink = !!data.clienteAvisoAutomatico?.enviado;
      reopenedRide = data;
      tx.update(rideRef, {
        status: 'pendente',
        motoboy: '',
        motoboyCpf: '',
        motoboyCnh: '',
        motoboyTelefone: '',
        motoboyFoto: admin.firestore.FieldValue.delete(),
        // Sem o link enviado ao cliente, o pagamento era so do motoboy anterior.
        ...(data.pagamento?.status === 'approved' || clienteRecebeuLink ? {} : { pagamento: admin.firestore.FieldValue.delete() }),
        aceitaEm: null,
        reabertaEm: admin.firestore.FieldValue.serverTimestamp(),
        motivoReabertura: `Backend reabriu: motoboy ${cleanText(data.motoboy || '', 80) || 'sem nome'} aceitou e nao avisou o cliente em ${Math.round(ACCEPTED_NOTICE_MS / 60000)} minutos`,
        // Historico para o painel do dono: quem aceitou e deixou a corrida voltar.
        reaberturas: [...(Array.isArray(data.reaberturas) ? data.reaberturas : []), {
          motoboy: cleanText(data.motoboy || '', 80),
          motoboyCpf: data.motoboyCpf || '',
          motoboyTelefone: data.motoboyTelefone || '',
          aceitaEmMs: acceptedAt,
          reabertaEmMs: Date.now(),
          clienteRecebeuLink
        }].slice(-10),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      });
      return true;
    }).catch((error) => {
      console.error('reopen late ride failed', rideRef.id, error);
      return false;
    });
    if (reopened) {
      releasedAvailabilityRides.push(rideRef.id);
      updated += 1;
      // Volta a tocar para os motoboys Disponiveis (antes ela voltava pra fila em silencio).
      const reaberta = { ...reopenedRide, status: 'pendente', motoboyCpf: '', motoboy: '' };
      notifyDriversAboutRide(rideRef.id, reaberta)
        .then((push) => saveRideDispatch(rideRef, push))
        .catch((error) => console.error('reopened ride push failed', rideRef.id, error?.message));
      if (reopenedRide?.clienteAvisoAutomatico?.enviado) {
        notifyClientRideReopened(reopenedRide).catch((error) => console.error('ride reopen client whatsapp failed', rideRef.id, error));
      }
    }
  }

  const pendingCarRides = await activeJobsSnapshot('corridasCarro', (job) => job.status === 'pendente',
    () => db.collection('corridasCarro').where('status', '==', 'pendente').get());
  pendingCarRides.forEach((doc) => {
    const data = doc.data() || {};
    const createdAt = Math.max(timestampMs(data.criadaEm), timestampMs(data.reabertaEm));
    if (createdAt && now - createdAt > CAR_RIDE_EXPIRE_MS) {
      batch.update(doc.ref, {
        status: 'expirada',
        expiradaEm: admin.firestore.FieldValue.serverTimestamp(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      });
      updated += 1;
      batchUpdated += 1;
    }
  });

  const pendingDeliveries = await activeJobsSnapshot('entregas', (job) => job.status === 'pendente',
    () => db.collection('entregas').where('status', '==', 'pendente').get());
  for (const doc of pendingDeliveries.docs) {
    const data = doc.data();
    const createdAt = Math.max(timestampMs(data.criadaEm), timestampMs(data.reabertaEm));
    if (createdAt && now - createdAt > DELIVERY_EXPIRE_MS) {
      await releaseDeliveryReservation(doc.ref, 'expirada', {
        expiradaEm: admin.firestore.FieldValue.serverTimestamp(),
      });
      updated += 1;
    }
  }

  if (batchUpdated > 0) await batch.commit();
  for (const id of releasedAvailabilityRides) driverAvailability.job('rides', id, 'pendente');
  if (releasedAvailabilityRides.length) driverAvailabilitySocket.publishAll();
  return { updated };
}

async function findRecentDuplicateRide(ride) {
  const now = Date.now();
  const snapshot = await activeJobsSnapshot('corridas', (job) => job.telefoneCliente === ride.telefoneCliente && ['pendente', 'aceita'].includes(job.status),
    () => db.collection('corridas')
      .where('telefoneCliente', '==', ride.telefoneCliente)
      .where('status', 'in', ['pendente', 'aceita'])
      .limit(10)
      .get());

  const origem = normalizeText(ride.origem);
  const destino = normalizeText(ride.destino);

  for (const doc of snapshot.docs) {
    const data = doc.data();
    const createdAt = timestampMs(data.criadaEm);
    if (!createdAt || now - createdAt > DUPLICATE_RIDE_MS) continue;
    if (normalizeText(data.origem) === origem && normalizeText(data.destino) === destino) {
      return doc.id;
    }
  }

  return '';
}

async function findRecentDuplicateDelivery(delivery) {
  const now = Date.now();
  const snapshot = await activeJobsSnapshot('entregas', (job) => job.telefoneEmpresa === delivery.telefoneEmpresa && ['pendente', 'aceita'].includes(job.status),
    () => db.collection('entregas')
      .where('telefoneEmpresa', '==', delivery.telefoneEmpresa)
      .where('status', 'in', ['pendente', 'aceita'])
      .limit(10)
      .get());

  const retirada = normalizeText(delivery.retirada);
  const entrega = normalizeText(delivery.entrega);

  for (const doc of snapshot.docs) {
    const data = doc.data();
    const createdAt = timestampMs(data.criadaEm);
    if (!createdAt || now - createdAt > DUPLICATE_RIDE_MS) continue;
    if (normalizeText(data.retirada) === retirada && normalizeText(data.entrega) === entrega
      && (data.entregaNaNota === true) === (delivery.entregaNaNota === true)
      && (!delivery.entregaNaNota || (data.tipoEntrega === delivery.tipoEntrega && data.paradas === delivery.paradas))) {
      return doc.id;
    }
  }

  return '';
}

async function releaseDeliveryReservation(deliveryRef, status, extra = {}) {
  let released = false;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(deliveryRef);
    if (!snap.exists) return;
    const delivery = snap.data();
    if (delivery.status === 'finalizada') {
      if (extra.resolucaoDono) { const error = new Error('Entrega já finalizada.'); error.status = 409; throw error; }
      return;
    }
    if (deliveryHeld(delivery) && !extra.resolucaoDono) {
      const error = new Error('A retirada já foi confirmada. Informe o problema ao suporte; o saldo fica reservado para conferência.'); error.status = 409; throw error;
    }
    if (extra.resolucaoDono && (!protectedDelivery(delivery) || !['aguardando_empresa','contestada'].includes(delivery.conclusaoStatus))) {
      const error = new Error('Esta entrega não está em conferência.'); error.status = 409; throw error;
    }

    const valor = money(delivery.saldoReservado || delivery.valor || 0);
    const companyRef = companyRefFromPhone(delivery.empresaId || delivery.telefoneEmpresa);
    const updates = {
      status,
      rastreamentoAtivo: false,
      motoboyLocalizacao: admin.firestore.FieldValue.delete(),
      localizacaoAtualizadaEm: admin.firestore.FieldValue.delete(),
      ...extra,
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    };

    const releaseBalance = valor > 0 && !delivery.saldoLiberadoEm && !delivery.saldoDebitadoEm && companyRef;
    // Chamada cancelada devolve as entregas da taxa avulsa, se ainda for o mesmo ciclo.
    const refundTaxa = status === 'cancelada' && Number(delivery.taxaAvulsaContada || 0) > 0 && !delivery.taxaAvulsaDevolvidaEm && companyRef;
    const companySnap = releaseBalance || refundTaxa ? await tx.get(companyRef) : null;
    const companyData = companySnap?.exists ? companySnap.data() || {} : {};
    const taxaRefund = {};
    if (refundTaxa) {
      if (Number(companyData.taxaAvulsaCiclo || 0) === Number(delivery.taxaAvulsaCiclo || 0)) {
        taxaRefund.taxaAvulsaUsadas = Math.max(0, Math.floor(Number(companyData.taxaAvulsaUsadas || 0)) - Number(delivery.taxaAvulsaContada));
      }
      updates.taxaAvulsaDevolvidaEm = admin.firestore.FieldValue.serverTimestamp();
    }

    if (!releaseBalance && Object.keys(taxaRefund).length) {
      tx.set(companyRef, { ...taxaRefund, atualizadaEm: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    }

    if (releaseBalance) {
      const balance = companyBalance(companyData);
      const nextReserved = money(Math.max(0, balance.reservado - valor));
      tx.set(companyRef, {
        reservado: nextReserved,
        ...taxaRefund,
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      tx.set(ledgerRef(companyRef.id), {
        tipo: 'liberacao_reserva',
        origem: status,
        entregaId: deliveryRef.id,
        valor,
        saldoAntes: balance.saldo,
        saldoDepois: balance.saldo,
        reservadoAntes: balance.reservado,
        reservadoDepois: nextReserved,
        criadoEm: admin.firestore.FieldValue.serverTimestamp()
      });
      updates.saldoLiberadoEm = admin.firestore.FieldValue.serverTimestamp();
      released = true;
    }

    if (extra.resolucaoDono) tx.set(deliveryRef.collection('confirmacoes').doc('resolucao_dono'), { acao: 'recusar_conclusao', motivo: extra.resolucaoDono.motivo, criadoEm: admin.firestore.FieldValue.serverTimestamp() });
    tx.update(deliveryRef, updates);
  });
  return released;
}

// Versao do servidor no ar (o painel do dono mostra e avisa quando o Render nao atualizou).
const SERVER_STARTED_AT = Date.now();
const SERVER_RELEASE = '2026-12-03-coleta-fora';
app.get('/api/version', (_req, res) => {
  res.set('cache-control', 'no-store');
  res.json({ ok: true, release: SERVER_RELEASE, commit: String(process.env.RENDER_GIT_COMMIT || '').slice(0, 7) || 'local', iniciadoEmMs: SERVER_STARTED_AT });
});

app.get('/health', (_req, res) => {
  // No plano free o Render dorme; um ping externo aqui acorda o servidor e confere os lembretes.
  runCustomerReminderTick().catch((error) => console.error('customer reminder health tick failed', error));
  res.json({
    ok: true,
    service: 'motoja-conchal-backend',
    release: 'telegram-grupo-v1',
    manualDeliveryDateMigration: manualDeliveryDateMigrationStatus
  });
});

app.get('/', (_req, res) => {
  res.json({
    ok: true,
    service: 'motoja-conchal-backend',
    site: process.env.APP_BASE_URL || null
  });
});

// ---------- Lugares conhecidos (cadastrados pelo dono no painel) ----------
// Comercio, hospital, escola...: o cliente digita o nome ("supermercado sao roque") e cai no ponto
// certo. Ficam na memoria (1 leitura do banco ao ligar o servidor e a cada cadastro).
let knownPlaces = [];
const placeWords = (value) => normalizeText(value).replace(/[^a-z0-9]+/g, ' ').trim();
async function loadKnownPlaces() {
  const snap = await db.collection('lugaresConhecidos').limit(500).get();
  knownPlaces = snap.docs.map((doc) => {
    const data = doc.data() || {};
    return { id: doc.id, ...data, frases: (Array.isArray(data.nomes) ? data.nomes : []).map(placeWords).filter((f) => f.length >= 3) };
  });
  return knownPlaces.length;
}
function findKnownPlace(text, cityKey = '') {
  const typed = ` ${placeWords(text)} `;
  let best = null;
  for (const place of knownPlaces) {
    if (cityKey && place.cidade !== cityKey) continue;
    for (const frase of place.frases) if (typed.includes(` ${frase} `) && (!best || frase.length > best.frase.length)) best = { place, frase };
  }
  return best?.place || null;
}
function knownPlaceFeature(place) {
  const cityName = GAZETTEER_CITIES[place.cidade]?.name || 'Conchal';
  const nome = place.nomes?.[0] || 'Lugar';
  const line2 = [place.bairro, `${cityName} - SP`].filter(Boolean).join(', ');
  return { type: 'Feature', geometry: { type: 'Point', coordinates: [place.lon, place.lat] },
    properties: { lat: place.lat, lon: place.lon, name: nome, suburb: place.bairro || undefined, city: cityName, county: cityName, state: 'São Paulo', country: 'Brasil',
      result_type: 'amenity', formatted: `${nome} - ${place.endereco ? `${place.endereco} - ` : ''}${line2}`, address_line1: place.endereco ? `${nome} - ${place.endereco}` : nome,
      address_line2: line2, match_confirmed: true, match_source: 'manual', match_precision: 'lugar', match_score: 1 } };
}

// Consumo do banco (Firestore) no painel do dono: hoje (no dia da cota do Firebase, que zera
// a meia-noite do Pacifico) por rota, o espelho ao vivo e os dias anteriores.
const DB_USAGE_SAVE_MS = 20 * 60 * 1000;
let dbUsageHistoryCache = null;
let dbUsagePreviousSaved = '';
const dbUsageRef = (day) => db.collection('sistema').doc(`consumoBanco-${day}`);
async function saveDbUsage() {
  const previous = dbUsage.previous();
  if (previous && previous.dia !== dbUsagePreviousSaved) {
    dbUsagePreviousSaved = previous.dia;
    await dbUsage.run('medidor de consumo', () => dbUsageRef(previous.dia).set({ ...previous, salvoEmMs: Date.now() }));
  }
  const today = dbUsage.snapshot(40);
  if (!today.leituras && !today.gravacoes) return;
  await dbUsage.run('medidor de consumo', () => dbUsageRef(today.dia).set({ ...today, salvoEmMs: Date.now() }));
}
async function restoreDbUsage() {
  // Continua a conta do dia depois de reiniciar (deploy no Render), salvando a cada 20 min.
  const saved = await dbUsage.run('medidor de consumo', () => dbUsageRef(dbUsage.day()).get());
  if (saved.exists) dbUsage.seed(saved.data());
  const timer = setInterval(() => saveDbUsage().catch((error) => console.error('db usage save failed', error?.message)), DB_USAGE_SAVE_MS);
  timer.unref?.();
  // Deploy/reinicio: salva a conta antes de sair (sem segurar o desligamento mais que 3 s).
  process.once('SIGTERM', () => {
    const sair = () => process.exit(0);
    setTimeout(sair, 3000).unref?.();
    saveDbUsage().catch(() => {}).finally(sair);
  });
}
app.get('/api/admin/db-usage', assertOwner, async (_req, res, next) => {
  try {
    res.set('cache-control', 'no-store');
    if (!dbUsageHistoryCache || Date.now() - dbUsageHistoryCache.at > 30 * 60 * 1000) {
      const today = dbUsage.day();
      const days = [...new Set([1, 2, 3, 4, 5, 6, 7].map((i) => quotaDayKey(new Date(Date.now() - i * 86400000))))].filter((day) => day !== today).slice(0, 6);
      const snaps = await db.getAll(...days.map(dbUsageRef));
      dbUsageHistoryCache = { at: Date.now(), dias: snaps.filter((snap) => snap.exists).map((snap) => {
        const data = snap.data() || {};
        return { dia: data.dia || snap.id.replace('consumoBanco-', ''), leituras: Number(data.leituras || 0), gravacoes: Number(data.gravacoes || 0), rotas: (data.rotas || []).slice(0, 5) };
      }) };
    }
    return res.json({
      ok: true,
      limites: { leituras: FREE_READS_PER_DAY, gravacoes: FREE_WRITES_PER_DAY },
      hoje: dbUsage.snapshot(25),
      espelho: liveJobs.stats(),
      anteriores: dbUsageHistoryCache.dias
    });
  } catch (error) {
    return next(error);
  }
});

app.get('/api/admin/places', assertOwner, (_req, res) => {
  res.json({ ok: true, lugares: knownPlaces.map(({ frases, ...place }) => place).sort((a, b) => String(a.nomes?.[0] || '').localeCompare(String(b.nomes?.[0] || ''))) });
});

app.post('/api/admin/places', assertOwner, async (req, res, next) => {
  try {
    const nomes = String(req.body?.nomes || '').split(/[;\n]/).map((n) => cleanText(n, 80)).filter((n) => n.length >= 3).slice(0, 8);
    const cidade = GAZETTEER_CITIES[req.body?.cidade] ? req.body.cidade : 'conchal';
    const endereco = cleanText(req.body?.endereco, 120);
    if (!nomes.length) return res.status(400).json({ error: 'nome_obrigatorio', message: 'Digite o nome do lugar (ex.: Supermercado São Roque).' });
    let lat = null, lon = null, bairro = cleanText(req.body?.bairro, 60), enderecoAchado = endereco;
    const coordenada = String(req.body?.coordenada || '').match(/(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)/);
    if (coordenada) { lat = Number(coordenada[1]); lon = Number(coordenada[2]); }
    else if (endereco) {
      const found = gazetteerFor(cidade)?.search(endereco).features?.[0]?.properties;
      if (found) { lat = found.lat; lon = found.lon; bairro = bairro || found.suburb || ''; enderecoAchado = found.address_line1 || endereco; }
    }
    if (!validCoordinate({ lat, lon }) || coordinateDistanceKm({ lat, lon }, RIDE_CITY_CENTERS[cidade]) > 25) {
      return res.status(400).json({ error: 'endereco_nao_achado', message: 'Não achei esse endereço na cidade. Confira rua e número, ou cole a coordenada do Google Maps (ex.: -22.3375, -47.1704).' });
    }
    const ref = db.collection('lugaresConhecidos').doc();
    const lugar = { nomes, cidade, endereco: enderecoAchado, bairro, lat: Number(lat.toFixed(6)), lon: Number(lon.toFixed(6)), criadoEmMs: Date.now() };
    await ref.set(lugar);
    knownPlaces.push({ id: ref.id, ...lugar, frases: nomes.map(placeWords).filter((f) => f.length >= 3) });
    return res.json({ ok: true, lugar: { id: ref.id, ...lugar } });
  } catch (error) { return next(error); }
});

app.post('/api/admin/places/:id/delete', assertOwner, async (req, res, next) => {
  try {
    const id = cleanText(req.params.id, 60);
    await db.collection('lugaresConhecidos').doc(id).delete();
    knownPlaces = knownPlaces.filter((place) => place.id !== id);
    return res.json({ ok: true });
  } catch (error) { return next(error); }
});

// Endereco digitado sem cidade: em qual cidade atendida a rua existe (so o cadastro do IBGE,
// na memoria; nao gasta Geoapify nem Firebase). O app busca primeiro na cidade que achou aqui.
app.get('/api/maps/geocode-cities', mapLimiter, (req, res) => {
  const text = cleanText(req.query.text, 220);
  if (!text) return res.status(400).json({ error: 'endereco_obrigatorio' });
  const cidades = [];
  for (const [key, info] of Object.entries(GAZETTEER_CITIES)) {
    if (findKnownPlace(text, key)) { cidades.push({ cidade: key, nome: info.name, nota: 1, lugar: true }); continue; }
    try {
      const gazetteer = gazetteerFor(key);
      if (!gazetteer) continue;
      const result = gazetteer.search(text);
      const props = result.features?.[0]?.properties;
      if (props) cidades.push({ cidade: key, nome: info.name, nota: Number(props.match_score || 0), endereco: props.formatted || '' });
      else if (result.ambiguous) cidades.push({ cidade: key, nome: info.name, nota: 0.9, ambiguo: true, sugestoes: (result.suggestions || []).slice(0, 4) });
    } catch (error) {
      console.error('geocode cities failed', key, error?.message);
    }
  }
  cidades.sort((a, b) => b.nota - a.nota);
  res.set('cache-control', 'no-store');
  return res.json({ ok: true, cidades });
});

app.get('/api/maps/geocode', mapLimiter, async (req, res, next) => {
  try {
    if (!GEOAPIFY_API_KEY) {
      res.status(500).json({ error: 'geoapify_nao_configurado', message: 'Mapa nao configurado no servidor.' });
      return;
    }

    const text = cleanText(req.query.text, 220);
    if (!text) {
      res.status(400).json({ error: 'endereco_obrigatorio', message: 'Informe o endereco para localizar.' });
      return;
    }

    const params = new URLSearchParams({
      text,
      lang: 'pt',
      limit: String(Math.min(5, Math.max(1, Number(req.query.limit) || 5))),
      apiKey: GEOAPIFY_API_KEY
    });
    const filter = cleanText(req.query.filter, 80);
    const bias = cleanText(req.query.bias, 80);
    if (/^rect:-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(filter)) params.set('filter', filter);
    if (/^proximity:-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(bias)) params.set('bias', bias);

    const original = cleanText(req.query.original, 220);
    // Endereco onde um motoboy ja entregou: vale o GPS da entrega (ex.: casa nova, condominio).
    const placeHint = requestedPlaceHint(text);
    const learnedCity = gazetteerCityKey(placeHint) || placeHint.replace(/\s+/g, '_');
    const learned = await learnedAddresses.lookup(original || text, learnedCity).catch(() => null);
    if (learned) {
      const cityName = GAZETTEER_CITIES[learnedCity]?.name || (placeHint ? placeHint.replace(/\b\w/g, (l) => l.toUpperCase()) : 'Conchal');
      const formatted = `${learned.texto} - ${cityName} - SP`;
      return res.json({ type: 'FeatureCollection', source: 'aprendido', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [learned.lon, learned.lat] },
        properties: { lat: learned.lat, lon: learned.lon, name: learned.texto, formatted, address_line1: learned.texto, address_line2: `${cityName} - SP`, city: cityName, county: cityName,
          state: 'São Paulo', country: 'Brasil', result_type: 'amenity', match_confirmed: true, match_source: 'aprendido', match_precision: 'entrega', match_score: learned.confirmacoes } }] });
    }
    // Lugar conhecido cadastrado pelo dono (na cidade pedida): vale o ponto cadastrado.
    const hintCity = gazetteerCityKey(placeHint) || '';
    const lugar = findKnownPlace(original || text, hintCity) || (hintCity ? null : findKnownPlace(original || text));
    if (lugar) return res.json({ type: 'FeatureCollection', source: 'lugar', features: [knownPlaceFeature(lugar)] });
    const data = await searchMapAddress({ text, original, apiKey: GEOAPIFY_API_KEY, filter: params.get('filter') || '', bias: params.get('bias') || '', city: requestedPlaceHint(text) || 'Conchal', limit: Number(params.get('limit')) });
    res.json(data);
  } catch (error) {
    next(error);
  }
});

app.get('/api/maps/reverse', mapLimiter, async (req, res, next) => {
  try {
    if (!GEOAPIFY_API_KEY) {
      res.status(500).json({ error: 'geoapify_nao_configurado', message: 'Mapa nao configurado no servidor.' });
      return;
    }

    const lat = Number(req.query.lat);
    const lon = Number(req.query.lon);
    if (!validCoordinate({ lat, lon })) {
      res.status(400).json({ error: 'coordenadas_invalidas', message: 'Coordenadas invalidas para consultar o mapa.' });
      return;
    }

    const params = new URLSearchParams({
      lat: String(lat),
      lon: String(lon),
      lang: 'pt',
      apiKey: GEOAPIFY_API_KEY
    });
    const response = await fetch(`https://api.geoapify.com/v1/geocode/reverse?${params.toString()}`);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      res.status(502).json({ error: 'geoapify_falhou', message: 'Nao consegui consultar o mapa agora.' });
      return;
    }
    res.json(data);
  } catch (error) {
    next(error);
  }
});

app.post('/api/maps/route', mapLimiter, async (req, res, next) => {
  try {
    const route = await calculateRoute(req.body?.points || [], { passos: req.body?.passos === true });
    res.json(route);
  } catch (error) {
    next(error);
  }
});

// ---------- Lote pela nota: enderecos no servidor, chat com a loja e distancia pela rua ----------
const noteBatchLimiter = rateLimit({ windowMs: 60 * 1000, limit: 40, standardHeaders: true, legacyHeaders: false });

function deliveryCompanyId(delivery = {}) {
  return String(delivery.empresaId || onlyDigits(delivery.telefoneEmpresa) || '');
}

// O celular do motoboy manda a lista inteira a cada mudanca; a empresa ve o andamento
// e cada "entregue" com GPS bom ensina onde aquele endereco fica.
app.post('/api/deliveries/:deliveryId/notas', noteBatchLimiter, async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.body?.driverCpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    await getDriverWithProof(driverCpf, req.body);
    const ref = db.collection('entregas').doc(String(req.params.deliveryId || ''));
    let delivery = null;
    let learn = [];
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw Object.assign(new Error('Entrega nao encontrada.'), { status: 404 });
      const current = snap.data() || {};
      if (onlyDigits(current.motoboyCpf) !== driverCpf) throw Object.assign(new Error('Entrega nao pertence ao motoboy.'), { status: 409 });
      if (current.entregaNaNota !== true) throw Object.assign(new Error('Esta entrega nao e um lote pela nota.'), { status: 409 });
      if (!['aceita', 'retirada'].includes(current.status)) throw Object.assign(new Error('Esta entrega ja foi encerrada.'), { status: 409, code: 'entrega_encerrada' });
      const stops = sanitizeStops(req.body?.paradas, Math.max(1, Number(current.paradas || 1)) + 10);
      learn = newlyDelivered(current.paradasNota || [], stops);
      const resumo = stopsSummary(stops, current.paradas);
      tx.set(ref, { paradasNota: stops, paradasNotaResumo: resumo, paradasNotaEmMs: Date.now() }, { merge: true });
      delivery = { ...current, paradasNota: stops, paradasNotaResumo: resumo };
    });
    const city = String(delivery.cidadeOperacao || 'conchal');
    await Promise.all(learn.map((stop) => learnedAddresses.learn({ texto: stop.texto, city, gps: stop.gpsEntrega }).catch(() => false)));
    emitDeliveryTracking(deliveryCompanyId(delivery), { deliveryId: ref.id, status: delivery.status, paradasNota: delivery.paradasNota, paradasNotaResumo: delivery.paradasNotaResumo });
    return res.json({ ok: true, resumo: delivery.paradasNotaResumo });
  } catch (error) {
    return next(error);
  }
});

// Chat da entrega entre o motoboy e a loja (o "nao achei o cliente" cai aqui com som na empresa).
async function deliveryChatParticipant(req, delivery) {
  const driverCpf = onlyDigits(req.body?.driverCpf);
  if (driverCpf) {
    await getDriverWithProof(driverCpf, req.body);
    return onlyDigits(delivery.motoboyCpf) === driverCpf ? 'motoboy' : '';
  }
  const header = String(req.header('authorization') || '');
  const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
  if (!token) return '';
  // O chat confere a cada 4 s: usa o login da loja guardado (cai quando o cadastro muda).
  const session = await cachedCompanySession(token, true);
  return session && deliveryCompanyId(delivery) === String(session.companyId) ? 'empresa' : '';
}

function deliveryChatOpen(delivery = {}) {
  if (['aceita', 'retirada'].includes(delivery.status)) return true;
  const closedAt = timestampMs(delivery.finalizadaEm || delivery.canceladaEm || delivery.atualizadaEm);
  return ['finalizada', 'cancelada'].includes(delivery.status) && closedAt && Date.now() - closedAt < 2 * 60 * 60 * 1000;
}

// Entre loja e motoboy o telefone do cliente pode passar (ajuda a achar a casa); links nao.
function maskDeliveryChatText(value) {
  return cleanText(value, RIDE_CHAT_MAX)
    .replace(/(?:https?:\/\/|www\.)\S+|\b(?:wa\.me|api\.whatsapp\.com|chat\.whatsapp\.com|instagram\.com|t\.me)\/?\S*/gi, '[link oculto]')
    .replace(/[^\S\n]{2,}/g, ' ')
    .trim();
}

app.post('/api/deliveries/:deliveryId/chat/send', rideChatLimiter, async (req, res, next) => {
  try {
    const ref = db.collection('entregas').doc(String(req.params.deliveryId || ''));
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'entrega_nao_encontrada' });
    const delivery = snap.data() || {};
    const autor = await deliveryChatParticipant(req, delivery);
    if (!autor) return res.status(403).json({ error: 'chat_nao_autorizado', message: 'Este chat e so da loja e do motoboy desta entrega.' });
    if (!['aceita', 'retirada'].includes(delivery.status)) return res.status(409).json({ error: 'chat_encerrado', message: 'O chat fica aberto so enquanto a entrega esta em andamento.' });
    const texto = maskDeliveryChatText(req.body?.texto);
    if (!texto) return res.status(400).json({ error: 'mensagem_vazia', message: 'Digite uma mensagem.' });
    if (!rideChatAllowed(`entrega:${ref.id}:${autor}`)) return res.status(429).json({ error: 'muitas_mensagens', message: 'Aguarde um pouco antes de mandar outra mensagem.' });
    const criadoEmMs = Date.now();
    const messageRef = ref.collection('chat').doc();
    const batch = db.batch();
    batch.set(messageRef, { autor, texto, criadoEmMs, criadoEm: admin.firestore.FieldValue.serverTimestamp() });
    batch.set(ref, { chatUltimaEmMs: criadoEmMs, chatUltimoAutor: autor, chatTotal: admin.firestore.FieldValue.increment(1) }, { merge: true });
    await batch.commit();
    chatRideCache.delete(`entregas/${ref.id}`);
    const mensagem = { id: messageRef.id, autor, texto, criadoEmMs };
    const companyId = onlyDigits(deliveryCompanyId(delivery));
    if (companyId) io.to(`company:${companyId}`).emit('delivery:chat', { deliveryId: ref.id, motoboy: delivery.motoboy || 'Motoboy', mensagem });
    return res.json({ ok: true, mensagem });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/deliveries/:deliveryId/chat/list', rideChatLimiter, async (req, res, next) => {
  try {
    const ref = db.collection('entregas').doc(String(req.params.deliveryId || ''));
    const snap = await chatJob('entregas', ref.id);
    if (!snap.exists) return res.status(404).json({ error: 'entrega_nao_encontrada' });
    const delivery = snap.ride;
    const voce = await deliveryChatParticipant(req, delivery);
    if (!voce) return res.status(403).json({ error: 'chat_nao_autorizado', message: 'Este chat e so da loja e do motoboy desta entrega.' });
    if (!deliveryChatOpen(delivery)) return res.json({ ok: true, voce, aberto: false, mensagens: [] });
    const depois = Math.max(0, Number(req.body?.depoisDeMs || 0));
    // Nada novo desde a ultima conferida: responde sem ler as mensagens no banco.
    if (depois && Number(delivery.chatUltimaEmMs || 0) <= depois) {
      return res.json({ ok: true, voce, aberto: ['aceita', 'retirada'].includes(delivery.status), mensagens: [],
        outro: voce === 'empresa' ? { nome: delivery.motoboy || 'Motoboy' } : { nome: delivery.empresa || 'Loja' } });
    }
    const query = depois ? ref.collection('chat').where('criadoEmMs', '>', depois) : ref.collection('chat');
    const messages = await query.limit(200).get();
    const mensagens = messages.docs
      .map((doc) => ({ id: doc.id, autor: doc.data().autor, texto: doc.data().texto, criadoEmMs: Number(doc.data().criadoEmMs || 0) }))
      .sort((a, b) => a.criadoEmMs - b.criadoEmMs);
    return res.json({ ok: true, voce, aberto: ['aceita', 'retirada'].includes(delivery.status), mensagens,
      outro: voce === 'empresa' ? { nome: delivery.motoboy || 'Motoboy' } : { nome: delivery.empresa || 'Loja' } });
  } catch (error) {
    return next(error);
  }
});

// Distancia pela rua do motoboy ate cada endereco do lote (OSRM table, gratis), para mostrar o mais perto de verdade.
const roadDistanceCache = new Map();
app.post('/api/maps/distances', mapLimiter, async (req, res, next) => {
  try {
    const point = (p) => (validCoordinate({ lat: Number(p?.lat), lon: Number(p?.lon) }) ? { lat: Number(p.lat), lon: Number(p.lon) } : null);
    const origem = point(req.body?.origem);
    const destinos = (Array.isArray(req.body?.destinos) ? req.body.destinos : []).slice(0, 25).map(point);
    if (!origem || !destinos.length || destinos.some((p) => !p)) return res.status(400).json({ error: 'pontos_invalidos' });
    const key = [origem, ...destinos].map((p) => `${p.lon.toFixed(4)},${p.lat.toFixed(4)}`).join(';');
    const cached = roadDistanceCache.get(key);
    if (cached && cached.expires > Date.now()) return res.json(cached.data);
    const response = await fetch(`https://router.project-osrm.org/table/v1/driving/${key}?sources=0&annotations=distance,duration`, { signal: AbortSignal.timeout(10000) });
    const table = response.ok ? await response.json() : null;
    if (!table || table.code !== 'Ok') return res.status(502).json({ error: 'distancias_indisponiveis' });
    const valor = (row, i) => (Number.isFinite(Number(row?.[i + 1])) && row[i + 1] !== null ? Math.round(Number(row[i + 1])) : null);
    const data = { ok: true, distancias: destinos.map((_, i) => valor(table.distances?.[0], i)), duracoes: destinos.map((_, i) => valor(table.durations?.[0], i)) };
    if (roadDistanceCache.size > 300) roadDistanceCache.delete(roadDistanceCache.keys().next().value);
    roadDistanceCache.set(key, { data, expires: Date.now() + 2 * 60 * 1000 });
    return res.json(data);
  } catch (error) {
    return next(error);
  }
});


function driverStatusHtml(title, item = {}) {
  const name = cleanText(item.motoboy || 'Motoboy Nexus MotoJa', 80);
  const phone = onlyDigits(item.motoboyTelefone);
  const photo = validDriverPhoto(item.motoboyFoto) || '';
  const service = cleanText(title, 60);
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${service}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#090911;color:#fff;font-family:system-ui,sans-serif}.card{width:min(92vw,390px);padding:24px;border-radius:22px;background:linear-gradient(180deg,#241614,#11121c);border:1px solid rgba(255,154,0,.28);text-align:center;box-shadow:0 20px 60px rgba(0,0,0,.4)}img{width:112px;height:112px;border-radius:50%;object-fit:cover;border:4px solid #ff9a00;background:#1b1b27}.empty{width:112px;height:112px;border-radius:50%;display:grid;place-items:center;margin:0 auto;background:#1b1b27;border:4px solid #ff9a00;color:#ff9a00;font-size:40px;font-weight:900}small{color:#ff9a00;font-weight:900;letter-spacing:1px;text-transform:uppercase}h1{font-size:24px;margin:12px 0 6px}.muted{color:#c8c8d6}.ok{color:#bfffd2;font-weight:800}</style></head><body><main class="card"><small>Nexus MotoJa</small><h1>${service}</h1>${photo ? `<img src="${photo}" alt="Foto do motoboy">` : '<div class="empty">MJ</div>'}<h2>${name}</h2><p class="muted">Este e o motoboy que aceitou o atendimento pelo app.</p>${phone ? `<p class="ok">WhatsApp: ${phone}</p>` : ''}</main></body></html>`;
}

app.get('/corrida/:rideId', async (req, res, next) => {
  try {
    const snap = await db.collection('corridas').doc(String(req.params.rideId || '')).get();
    if (!snap.exists) return res.status(404).send('Corrida nao encontrada.');
    if (safeEqual(String(req.query.t || ''), rideLinkToken(snap.id))) return res.redirect(302, rideTrackingUrl(snap.id));
    const nonce = crypto.randomBytes(16).toString('base64');
    res.set('content-security-policy', `default-src 'self'; script-src 'self' 'nonce-${nonce}' https://unpkg.com; style-src 'self' 'unsafe-inline' https://unpkg.com; img-src 'self' data: https://*.tile.openstreetmap.org https:; connect-src 'self'; font-src 'self' data:; frame-ancestors 'none'; base-uri 'none'`);
    return res.type('html').send(rideTrackingHtml(snap.id, snap.data() || {}, nonce));
  } catch (error) {
    return next(error);
  }
});

app.get('/entrega/:deliveryId', async (req, res, next) => {
  try {
    const snap = await db.collection('entregas').doc(String(req.params.deliveryId || '')).get();
    if (!snap.exists) return res.status(404).send('Entrega nao encontrada.');
    return res.type('html').send(driverStatusHtml('Motoboy da entrega', snap.data() || {}));
  } catch (error) {
    return next(error);
  }
});

app.post('/api/admin/login', authLimiter, (req, res) => {
  const failure = checkOwnerPassword(req, String(req.body.password || ''));
  if (failure) return res.status(failure.status).json(failure.body);
  return res.json({ ok: true });
});

app.post('/api/support/register', authLimiter, async (req, res, next) => {
  try {
    const nome = cleanText(req.body.nome, 100);
    const cpf = onlyDigits(req.body.cpf);
    const telefone = onlyDigits(req.body.telefone).slice(0, 11);
    const birth = validBirthDate(req.body.dataNascimento);
    const foto = validDriverPhoto(req.body.foto);
    const password = String(req.body.password || '');
    const consentAccepted = req.body.consentAccepted === true;
    if (nome.split(' ').filter(Boolean).length < 2) {
      return res.status(400).json({ error: 'nome_completo_obrigatorio', message: 'Informe nome e sobrenome.' });
    }
    if (!validCpf(cpf)) return res.status(400).json({ error: 'cpf_invalido', message: 'Confira o CPF informado.' });
    if (!birth || birth.age < 18) return res.status(400).json({ error: 'data_nascimento_invalida', message: 'O cadastro de suporte exige idade mínima de 18 anos.' });
    if (telefone.length < 10) return res.status(400).json({ error: 'telefone_invalido', message: 'Informe um WhatsApp com DDD.' });
    if (!foto) return res.status(400).json({ error: 'foto_invalida', message: 'Envie uma foto nítida do rosto.' });
    if (!consentAccepted) return res.status(400).json({ error: 'consentimento_obrigatorio', message: 'Confirme o uso dos dados para identificação e segurança.' });
    if (!validSupportPassword(password)) {
      return res.status(400).json({ error: 'senha_fraca', message: 'Use pelo menos 10 caracteres, com letra maiúscula, minúscula e número.' });
    }

    const accountId = hashSecret(cpf);
    const accountRef = db.collection('contasSuporte').doc(accountId);
    const existing = await accountRef.get();
    if (existing.exists) {
      return res.status(409).json({ error: 'cpf_ja_cadastrado', message: 'Este CPF já possui cadastro. Entre com sua senha ou fale com o dono.' });
    }
    const auth = supportPasswordHash(password);
    const cpfEncrypted = encryptSecret(cpf);
    const birthEncrypted = encryptSecret(birth.text);
    const fotoEncrypted = encryptSecret(foto);
    if (!cpfEncrypted || !birthEncrypted || !fotoEncrypted) {
      return res.status(503).json({ error: 'criptografia_indisponivel', message: 'Cadastro temporariamente indisponível. Fale com o dono.' });
    }

    await accountRef.create({
      nome,
      telefone,
      cpfHash: accountId,
      cpfFinal: cpf.slice(-4),
      cpfEncrypted,
      dataNascimentoEncrypted: birthEncrypted,
      fotoEncrypted,
      passwordSalt: auth.salt,
      passwordHash: auth.hash,
      passwordIterations: auth.iterations,
      status: 'aguardando_aprovacao',
      consentimentoDadosVersao: 'support-access-v1',
      consentimentoDadosEm: admin.firestore.FieldValue.serverTimestamp(),
      cadastradaEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    });
    adminStateCache = null;
    await writeSupportAudit(accountId, 'cadastro_enviado').catch((error) => console.error('support audit failed', error));
    return res.status(201).json({
      ok: true,
      pendingApproval: true,
      message: 'Cadastro enviado. Aguarde a aprovação do dono da MotoJÁ antes de entrar.'
    });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/support/login', authLimiter, async (req, res, next) => {
  try {
    const cpf = onlyDigits(req.body.cpf);
    const password = String(req.body.password || '');
    if (!validCpf(cpf) || !password) return res.status(401).json({ error: 'credenciais_invalidas', message: 'CPF ou senha incorretos.' });
    const accountId = hashSecret(cpf);
    const accountRef = db.collection('contasSuporte').doc(accountId);
    const snapshot = await accountRef.get();
    const account = snapshot.data() || {};
    if (!snapshot.exists || !verifySupportPassword(password, account)) {
      return res.status(401).json({ error: 'credenciais_invalidas', message: 'CPF ou senha incorretos.' });
    }
    const status = supportAccountStatus(account);
    if (status !== 'aprovada') {
      return res.status(403).json({
        error: status === 'bloqueada' ? 'conta_suporte_bloqueada' : 'conta_suporte_aguardando_aprovacao',
        message: status === 'bloqueada' ? 'Conta bloqueada. Fale com o dono da MotoJÁ.' : 'Seu cadastro ainda está aguardando aprovação do dono.'
      });
    }
    const token = await issueSupportSession(accountRef);
    await writeSupportAudit(accountId, 'login_realizado', {
      userAgent: cleanText(req.header('user-agent'), 160)
    }).catch((error) => console.error('support audit failed', error));
    const updated = await accountRef.get();
    return res.json({ ok: true, token, expiresInMs: SUPPORT_SESSION_MS, account: publicSupportAccount(updated.data() || {}, accountId) });
  } catch (error) {
    return next(error);
  }
});

app.get('/api/support/me', assertSupport, (req, res) => {
  return res.json({ ok: true, account: publicSupportAccount(req.supportAccount, req.supportAccountId) });
});

app.post('/api/support/logout', assertSupport, async (req, res, next) => {
  try {
    await db.runTransaction(async (tx) => {
      const snapshot = await tx.get(req.supportAccountSnap.ref);
      const sessions = { ...(snapshot.data()?.supportSessions || {}) };
      delete sessions[req.supportSessionHash];
      tx.set(req.supportAccountSnap.ref, {
        supportSessions: sessions,
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
    });
    await writeSupportAudit(req.supportAccountId, 'logout_realizado').catch((error) => console.error('support audit failed', error));
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

app.get('/api/support/operations', assertSupport, async (req, res, next) => {
  try {
    if (supportOperationsCache && supportOperationsCache.expiresAt > Date.now()) {
      return res.json(supportOperationsCache.payload);
    }
    const activeStatuses = ['pendente', 'aceita', 'retirada'];
    const [ridesSnap, deliveriesSnap, carRidesSnap] = await Promise.all([
      activeJobsSnapshot('corridas', (job) => activeStatuses.includes(job.status), () => db.collection('corridas').where('status', 'in', activeStatuses).limit(100).get()),
      activeJobsSnapshot('entregas', (job) => activeStatuses.includes(job.status), () => db.collection('entregas').where('status', 'in', activeStatuses).limit(100).get()),
      activeJobsSnapshot('corridasCarro', (job) => CAR_LIVE_STATUSES.includes(job.status), () => db.collection('corridasCarro').where('status', 'in', CAR_LIVE_STATUSES).limit(100).get())
    ]);
    const operations = [
      ...ridesSnap.docs.map((doc) => supportOperation('corrida', doc.id, doc.data() || {})),
      ...deliveriesSnap.docs.map((doc) => supportOperation('entrega', doc.id, doc.data() || {})),
      ...carRidesSnap.docs.map((doc) => supportOperation('carro', doc.id, doc.data() || {}))
    ].sort((a, b) => Number(b.alertVersion || 0) - Number(a.alertVersion || 0));
    const payload = { ok: true, operations, updatedAtMs: Date.now() };
    supportOperationsCache = { payload, expiresAt: Date.now() + 60 * 1000 };
    return res.json(payload);
  } catch (error) {
    return next(error);
  }
});

app.post('/api/support/alerts/:kind/:jobId/acknowledge', assertSupport, async (req, res, next) => {
  try {
    const kind = ['entrega', 'corrida', 'carro'].includes(req.params.kind) ? req.params.kind : '';
    const jobId = cleanText(req.params.jobId, 120);
    if (!kind || !jobId) return res.status(400).json({ error: 'alerta_invalido' });
    const collection = kind === 'entrega' ? 'entregas' : kind === 'carro' ? 'corridasCarro' : 'corridas';
    const jobRef = db.collection(collection).doc(jobId);
    let result = null;
    await db.runTransaction(async (tx) => {
      const snapshot = await tx.get(jobRef);
      if (!snapshot.exists) {
        const error = new Error('Chamado não encontrado.');
        error.status = 404;
        throw error;
      }
      const job = snapshot.data() || {};
      if (!['pendente', 'aceita', 'retirada', 'motorista_chegou', 'em_andamento'].includes(job.status)) {
        const error = new Error('Este chamado não está mais ativo.');
        error.status = 409;
        throw error;
      }
      const alertVersion = supportAlertVersion(job);
      if (Number(job.suporteAlertaVersao || 0) !== alertVersion) {
        tx.set(jobRef, {
          suporteAlertaVersao: alertVersion,
          suporteAssumidoPorId: req.supportAccountId,
          suporteAssumidoPor: cleanText(req.supportAccount.nome, 100),
          suporteAssumidoEm: admin.firestore.FieldValue.serverTimestamp(),
          atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
      }
      result = { alertVersion, alreadyAcknowledged: Number(job.suporteAlertaVersao || 0) === alertVersion };
    });
    emitSupportOperationsRefresh();
    await writeSupportAudit(req.supportAccountId, 'alerta_assumido', { kind, jobId, alertVersion: result.alertVersion })
      .catch((error) => console.error('support audit failed', error));
    return res.json({ ok: true, ...result });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/support/alerts/acknowledge-all', assertSupport, async (req, res, next) => {
  try {
    const activeStatuses = ['pendente', 'aceita', 'retirada'];
    const [ridesSnap, deliveriesSnap, carRidesSnap] = await Promise.all([
      activeJobsSnapshot('corridas', (job) => activeStatuses.includes(job.status), () => db.collection('corridas').where('status', 'in', activeStatuses).limit(100).get()),
      activeJobsSnapshot('entregas', (job) => activeStatuses.includes(job.status), () => db.collection('entregas').where('status', 'in', activeStatuses).limit(100).get()),
      activeJobsSnapshot('corridasCarro', (job) => CAR_LIVE_STATUSES.includes(job.status), () => db.collection('corridasCarro').where('status', 'in', CAR_LIVE_STATUSES).limit(100).get())
    ]);
    const batch = db.batch();
    let count = 0;
    const markDoc = (doc) => {
      const data = doc.data() || {};
      const alertVersion = supportAlertVersion(data);
      if (Number(data.suporteAlertaVersao || 0) !== alertVersion) {
        batch.set(doc.ref, {
          suporteAlertaVersao: alertVersion,
          suporteAssumidoPorId: req.supportAccountId,
          suporteAssumidoPor: cleanText(req.supportAccount.nome, 100),
          suporteAssumidoEm: admin.firestore.FieldValue.serverTimestamp(),
          atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
        count++;
      }
    };
    ridesSnap.docs.forEach(markDoc);
    deliveriesSnap.docs.forEach(markDoc);
    carRidesSnap.docs.forEach(markDoc);
    if (count > 0) {
      await batch.commit();
      emitSupportOperationsRefresh();
      await writeSupportAudit(req.supportAccountId, 'todos_alertas_assumidos', { count })
        .catch((error) => console.error('support audit failed', error));
    }
    return res.json({ ok: true, count });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/support/operations/:kind/:jobId/finish', assertSupport, async (req, res, next) => {
  try {
    const kind = ['entrega', 'corrida', 'carro'].includes(req.params.kind) ? req.params.kind : '';
    const jobId = cleanText(req.params.jobId, 120);
    const reason = cleanText(req.body.reason || 'Finalizada pelo suporte MotoJa', 250);
    const requestedValue = money(req.body.valor);
    if (!kind || !jobId) return res.status(400).json({ error: 'chamado_invalido' });

    if (kind === 'corrida') {
      const rideRef = db.collection('corridas').doc(jobId);
      let finishedDriverCpf = '';
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(rideRef);
        if (!snap.exists) {
          const error = new Error('Corrida nao encontrada.');
          error.status = 404;
          throw error;
        }
        const ride = snap.data() || {};
        if (ride.status === 'finalizada') {
          const error = new Error('Corrida ja foi finalizada.');
          error.status = 409;
          throw error;
        }

        let driverCpf = onlyDigits(ride.motoboyCpf || req.body.driverCpf);
        let driverRef = null;
        let driverSnap = null;
        let driverData = {
          nome: ride.motoboy || '',
          cpf: driverCpf,
          cnh: ride.motoboyCnh || '',
          telefone: onlyDigits(ride.motoboyTelefone),
          fotoMotoboy: ride.motoboyFoto || ''
        };

        if (driverCpf.length === 11) {
          driverRef = db.collection('motoboys').doc(driverCpf);
          driverSnap = await tx.get(driverRef);
          if (driverSnap.exists) {
            const ed = driverSnap.data() || {};
            driverData = {
              nome: ride.motoboy || ed.nome || '',
              cpf: driverCpf,
              cnh: ride.motoboyCnh || ed.cnh || '',
              telefone: onlyDigits(ride.motoboyTelefone || ed.telefone),
              fotoMotoboy: ride.motoboyFoto || ed.fotoMotoboy || ''
            };
          }
        }

        finishedDriverCpf = driverCpf;
        const valorOriginal = money(ride.pagamento?.total || ride.valor || 0);
        const valor = requestedValue > 0 ? requestedValue : valorOriginal;
        const split = rideSplitAmounts(valor, ride.km, timestampMs(ride.criadaEm));
        const performedAtMs = timestampMs(ride.aceitaEm) || timestampMs(ride.criadaEm) || Date.now();
        const performedAt = admin.firestore.Timestamp.fromMillis(performedAtMs);

        if (driverCpf.length === 11 && valor > 0) {
          const earningEvent = driverEarningEvent('corrida', rideRef.id, { ...ride, valor, ganhoMotoboy: split.driverAmount }, performedAtMs);
          await recordDriverEarning(tx, driverCpf, earningEvent);
        }

        tx.set(rideRef, {
          status: 'finalizada',
          finalizadaEm: performedAt,
          realizadaEm: performedAt,
          finalizadaPeloSuporteEm: admin.firestore.FieldValue.serverTimestamp(),
          finalizadaPorSuporteNome: cleanText(req.supportAccount.nome, 100),
          motivoFinalizacaoManual: reason,
          rastreamentoAtivo: false,
          motoboyLocalizacao: admin.firestore.FieldValue.delete(),
          localizacaoAtualizadaEm: admin.firestore.FieldValue.delete(),
          ganhoContabilizadoEm: admin.firestore.FieldValue.serverTimestamp(),
          ganhoMotoboy: split.driverAmount,
          ganhoApp: split.appFee,
          percentualMotoboy: split.driverPercent,
          percentualApp: split.appPercent,
          valorMotoboy: split.driverAmount,
          valorApp: split.appFee,
          valor,
          pagamento: {
            ...(ride.pagamento || {}),
            status: 'approved',
            metodo: ride.pagamento?.metodo || 'ajuste_manual_suporte',
            aprovadoPeloSuporteEm: admin.firestore.FieldValue.serverTimestamp(),
            motivoAprovacaoManual: reason
          },
          atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });

        if (driverRef && driverSnap && driverSnap.exists) {
          tx.set(driverRef, { corridaAtivaId: admin.firestore.FieldValue.delete(), atualizadoEm: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
        }
      });
      clearDriverProofCache(finishedDriverCpf);
      adminStateCache = null;
      emitSupportOperationsRefresh();
      await writeSupportAudit(req.supportAccountId, 'corrida_finalizada_pelo_suporte', { jobId, reason, valor: requestedValue })
        .catch((error) => console.error('support audit failed', error));
      return res.json({ ok: true });
    }

    if (kind === 'entrega') {
      const deliveryRef = db.collection('entregas').doc(jobId);
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(deliveryRef);
        if (!snap.exists) {
          const error = new Error('Entrega nao encontrada.');
          error.status = 404;
          throw error;
        }
        const delivery = snap.data() || {};
        if (delivery.status === 'finalizada') {
          const error = new Error('Entrega ja foi finalizada.');
          error.status = 409;
          throw error;
        }

        const valor = requestedValue > 0 ? requestedValue : money(delivery.saldoReservado || delivery.valor || 0);
        const split = deliverySplit({ ...delivery, valor });
        const driverCpf = onlyDigits(delivery.motoboyCpf);
        const performedAtMs = manualDeliveryPerformedAtMs(delivery);
        const performedAt = admin.firestore.Timestamp.fromMillis(performedAtMs);

        if (driverCpf.length === 11 && valor > 0) {
          const earningEvent = driverEarningEvent('entrega', deliveryRef.id, { ...delivery, valor, ganhoMotoboy: split.driverAmount }, performedAtMs);
          await recordDriverEarning(tx, driverCpf, earningEvent);
        }

        tx.set(deliveryRef, {
          status: 'finalizada',
          finalizadaEm: performedAt,
          realizadaEm: performedAt,
          finalizadaPeloSuporteEm: admin.firestore.FieldValue.serverTimestamp(),
          finalizadaPorSuporteNome: cleanText(req.supportAccount.nome, 100),
          motivoFinalizacaoManual: reason,
          rastreamentoAtivo: false,
          motoboyLocalizacao: admin.firestore.FieldValue.delete(),
          localizacaoAtualizadaEm: admin.firestore.FieldValue.delete(),
          ganhoContabilizadoEm: admin.firestore.FieldValue.serverTimestamp(),
          ganhoMotoboy: split.driverAmount,
          ganhoApp: split.appFee,
          atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
      });
      adminStateCache = null;
      emitSupportOperationsRefresh();
      await writeSupportAudit(req.supportAccountId, 'entrega_finalizada_pelo_suporte', { jobId, reason, valor: requestedValue })
        .catch((error) => console.error('support audit failed', error));
      return res.json({ ok: true });
    }

    if (kind === 'carro') {
      const ref = db.collection('corridasCarro').doc(jobId);
      let finishedDriverCpf = '';
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) {
          const error = new Error('Corrida de carro nao encontrada.');
          error.status = 404;
          throw error;
        }
        const ride = snap.data() || {};
        if (ride.status === 'finalizada') return;
        const driverCpf = onlyDigits(ride.motoristaCpf);
        finishedDriverCpf = driverCpf;
        const driverRef = driverCpf.length === 11 ? db.collection('carroMotoristas').doc(driverCpf) : null;
        const driverSnap = driverRef ? await tx.get(driverRef) : null;
        const performedAtMs = timestampMs(ride.iniciadaEm) || timestampMs(ride.aceitaEm) || timestampMs(ride.criadaEm) || Date.now();
        const performedAt = admin.firestore.Timestamp.fromMillis(performedAtMs);

        if (driverCpf.length === 11) {
          const earningEvent = driverEarningEvent('carro', ref.id, ride, performedAtMs);
          await recordDriverEarning(tx, driverCpf, earningEvent);
        }

        tx.set(ref, {
          status: 'finalizada',
          finalizadaEm: performedAt,
          realizadaEm: performedAt,
          finalizadaPeloSuporteEm: admin.firestore.FieldValue.serverTimestamp(),
          finalizadaPorSuporteNome: cleanText(req.supportAccount.nome, 100),
          motivoFinalizacaoManual: reason,
          ganhoContabilizadoEm: admin.firestore.FieldValue.serverTimestamp(),
          motoristaLocalizacao: admin.firestore.FieldValue.delete(),
          atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });

        if (driverRef && driverSnap && driverSnap.exists) {
          tx.set(driverRef, { corridaAtivaId: admin.firestore.FieldValue.delete(), corridaAtivaDesde: admin.firestore.FieldValue.delete(), atualizadoEm: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
        }
      });
      clearCarDriverCache(finishedDriverCpf);
      adminStateCache = null;
      emitSupportOperationsRefresh();
      await writeSupportAudit(req.supportAccountId, 'carro_finalizado_pelo_suporte', { jobId, reason })
        .catch((error) => console.error('support audit failed', error));
      return res.json({ ok: true });
    }

    return res.status(400).json({ error: 'tipo_invalido' });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/support/operations/:kind/:jobId/cancel', assertSupport, async (req, res, next) => {
  try {
    const kind = ['entrega', 'corrida', 'carro'].includes(req.params.kind) ? req.params.kind : '';
    const jobId = cleanText(req.params.jobId, 120);
    const reason = cleanText(req.body.reason || 'Cancelada pelo suporte MotoJa', 250);
    if (!kind || !jobId) return res.status(400).json({ error: 'chamado_invalido' });

    const collection = kind === 'entrega' ? 'entregas' : kind === 'carro' ? 'corridasCarro' : 'corridas';
    const ref = db.collection(collection).doc(jobId);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'chamado_nao_encontrado' });

    await ref.set({
      status: 'cancelada',
      rastreamentoAtivo: false,
      motoboyLocalizacao: admin.firestore.FieldValue.delete(),
      motoristaLocalizacao: admin.firestore.FieldValue.delete(),
      localizacaoAtualizadaEm: admin.firestore.FieldValue.delete(),
      motivoCancelamento: reason,
      canceladoPor: `Suporte: ${cleanText(req.supportAccount.nome, 80)}`,
      canceladoEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    adminStateCache = null;
    emitSupportOperationsRefresh();
    await writeSupportAudit(req.supportAccountId, 'chamado_cancelado_pelo_suporte', { kind, jobId, reason })
      .catch((error) => console.error('support audit failed', error));
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/support/operations/:kind/:jobId/reassign-to-queue', assertSupport, async (req, res, next) => {
  try {
    const kind = ['entrega', 'corrida', 'carro'].includes(req.params.kind) ? req.params.kind : '';
    const jobId = cleanText(req.params.jobId, 120);
    const reason = cleanText(req.body.reason || 'Devolvida para a fila pelo suporte MotoJa', 250);
    if (!kind || !jobId) return res.status(400).json({ error: 'chamado_invalido' });

    if (kind === 'corrida') {
      const ref = db.collection('corridas').doc(jobId);
      let previousDriverCpf = '';
      let reaberta = null;
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) throw new Error('Corrida nao encontrada.');
        const ride = snap.data() || {};
        if (['finalizada', 'cancelada'].includes(ride.status)) {
          throw new Error('Corrida ja foi finalizada ou cancelada.');
        }
        previousDriverCpf = onlyDigits(ride.motoboyCpf);
        reaberta = { ...ride, status: 'pendente', motoboy: '', motoboyCpf: '' };
        tx.update(ref, {
          status: 'pendente',
          motoboy: admin.firestore.FieldValue.delete(),
          motoboyCpf: admin.firestore.FieldValue.delete(),
          motoboyCnh: admin.firestore.FieldValue.delete(),
          motoboyTelefone: admin.firestore.FieldValue.delete(),
          motoboyFoto: admin.firestore.FieldValue.delete(),
          aceitaEm: admin.firestore.FieldValue.delete(),
          rastreamentoAtivo: false,
          motoboyLocalizacao: admin.firestore.FieldValue.delete(),
          localizacaoAtualizadaEm: admin.firestore.FieldValue.delete(),
          reabertaEm: admin.firestore.FieldValue.serverTimestamp(),
          motivoReabertura: `Suporte (${cleanText(req.supportAccount.nome, 80)}): ${reason}`,
          atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
        });
        if (previousDriverCpf.length === 11) {
          tx.set(db.collection('motoboys').doc(previousDriverCpf), {
            corridaAtivaId: admin.firestore.FieldValue.delete(),
            atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
          }, { merge: true });
        }
      });
      clearDriverProofCache(previousDriverCpf);
      adminStateCache = null;
      emitSupportOperationsRefresh();
      if (previousDriverCpf.length === 11) driverAvailability.job('rides', jobId, 'pendente');
      if (reaberta) notifyDriversAboutRide(jobId, reaberta).then((push) => saveRideDispatch(ref, push))
        .catch((error) => console.error('support requeue push failed', jobId, error?.message));
      await writeSupportAudit(req.supportAccountId, 'corrida_devolvida_para_fila', { jobId, previousDriverCpf, reason })
        .catch((error) => console.error('support audit failed', error));
      return res.json({ ok: true });
    }

    if (kind === 'entrega') {
      const ref = db.collection('entregas').doc(jobId);
      let previousDriverCpf = '';
      let reaberta = null;
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) throw new Error('Entrega nao encontrada.');
        const delivery = snap.data() || {};
        if (['finalizada', 'cancelada'].includes(delivery.status)) {
          throw new Error('Entrega ja foi finalizada ou cancelada.');
        }
        previousDriverCpf = onlyDigits(delivery.motoboyCpf);
        reaberta = { ...delivery, status: 'pendente', motoboy: '', motoboyCpf: '' };
        tx.update(ref, {
          status: 'pendente',
          motoboy: admin.firestore.FieldValue.delete(),
          motoboyCpf: admin.firestore.FieldValue.delete(),
          motoboyCnh: admin.firestore.FieldValue.delete(),
          motoboyTelefone: admin.firestore.FieldValue.delete(),
          motoboyFoto: admin.firestore.FieldValue.delete(),
          aceitaEm: admin.firestore.FieldValue.delete(),
          retiradaConfirmadaEm: admin.firestore.FieldValue.delete(),
          rastreamentoAtivo: false,
          motoboyLocalizacao: admin.firestore.FieldValue.delete(),
          localizacaoAtualizadaEm: admin.firestore.FieldValue.delete(),
          reabertaEm: admin.firestore.FieldValue.serverTimestamp(),
          motivoReabertura: `Suporte (${cleanText(req.supportAccount.nome, 80)}): ${reason}`,
          atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
        });
        if (previousDriverCpf.length === 11) {
          tx.set(db.collection('motoboys').doc(previousDriverCpf), {
            corridaAtivaId: admin.firestore.FieldValue.delete(),
            atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
          }, { merge: true });
        }
      });
      clearDriverProofCache(previousDriverCpf);
      adminStateCache = null;
      emitSupportOperationsRefresh();
      if (previousDriverCpf.length === 11) driverAvailability.job('deliveries', jobId, 'pendente');
      if (reaberta) notifyDriversAboutDelivery(jobId, reaberta)
        .catch((error) => console.error('support requeue push failed', jobId, error?.message));
      await writeSupportAudit(req.supportAccountId, 'entrega_devolvida_para_fila', { jobId, previousDriverCpf, reason })
        .catch((error) => console.error('support audit failed', error));
      return res.json({ ok: true });
    }

    if (kind === 'carro') {
      const ref = db.collection('corridasCarro').doc(jobId);
      let previousDriverCpf = '';
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) throw new Error('Corrida de carro nao encontrada.');
        const ride = snap.data() || {};
        if (['finalizada', 'cancelada'].includes(ride.status)) {
          throw new Error('Corrida ja foi finalizada ou cancelada.');
        }
        previousDriverCpf = onlyDigits(ride.motoristaCpf);
        tx.update(ref, {
          status: 'pendente',
          motorista: admin.firestore.FieldValue.delete(),
          motoristaCpf: admin.firestore.FieldValue.delete(),
          motoristaTelefone: admin.firestore.FieldValue.delete(),
          motoristaFoto: admin.firestore.FieldValue.delete(),
          aceitaEm: admin.firestore.FieldValue.delete(),
          motoristaChegouEm: admin.firestore.FieldValue.delete(),
          iniciadaEm: admin.firestore.FieldValue.delete(),
          motoristaLocalizacao: admin.firestore.FieldValue.delete(),
          localizacaoAtualizadaEm: admin.firestore.FieldValue.delete(),
          reabertaEm: admin.firestore.FieldValue.serverTimestamp(),
          motivoReabertura: `Suporte (${cleanText(req.supportAccount.nome, 80)}): ${reason}`,
          atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
        });
        if (previousDriverCpf.length === 11) {
          tx.set(db.collection('carroMotoristas').doc(previousDriverCpf), {
            corridaAtivaId: admin.firestore.FieldValue.delete(),
            corridaAtivaDesde: admin.firestore.FieldValue.delete(),
            atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
          }, { merge: true });
        }
      });
      clearCarDriverCache(previousDriverCpf);
      adminStateCache = null;
      emitSupportOperationsRefresh();
      await writeSupportAudit(req.supportAccountId, 'carro_devolvido_para_fila', { jobId, previousDriverCpf, reason })
        .catch((error) => console.error('support audit failed', error));
      return res.json({ ok: true });
    }

    return res.status(400).json({ error: 'tipo_invalido' });
  } catch (error) {
    return next(error);
  }
});

app.get('/api/admin/support/accounts', assertOwner, async (_req, res, next) => {
  try {
    const snapshot = await db.collection('contasSuporte').limit(100).get();
    const accounts = snapshot.docs
      .map((doc) => publicSupportAccount(doc.data() || {}, doc.id, true))
      .sort((a, b) => timestampMs(b.cadastradaEm) - timestampMs(a.cadastradaEm));
    return res.json({ ok: true, accounts });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/admin/support/accounts/:accountId/approve', assertOwner, async (req, res, next) => {
  try {
    const accountId = String(req.params.accountId || '');
    if (!/^[a-f0-9]{64}$/.test(accountId)) return res.status(400).json({ error: 'conta_suporte_invalida' });
    const ref = db.collection('contasSuporte').doc(accountId);
    const snapshot = await ref.get();
    if (!snapshot.exists) return res.status(404).json({ error: 'conta_suporte_nao_encontrada' });
    await ref.set({
      status: 'aprovada',
      motivoBloqueio: admin.firestore.FieldValue.delete(),
      supportSessions: admin.firestore.FieldValue.delete(),
      aprovadaEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    adminStateCache = null;
    await writeSupportAudit(accountId, 'conta_aprovada_pelo_dono').catch((error) => console.error('support audit failed', error));
    const updated = await ref.get();
    return res.json({ ok: true, account: publicSupportAccount(updated.data() || {}, accountId, true) });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/admin/support/accounts/:accountId/block', assertOwner, async (req, res, next) => {
  try {
    const accountId = String(req.params.accountId || '');
    const reason = cleanText(req.body.reason || 'Acesso encerrado pelo dono', 250);
    if (!/^[a-f0-9]{64}$/.test(accountId)) return res.status(400).json({ error: 'conta_suporte_invalida' });
    const ref = db.collection('contasSuporte').doc(accountId);
    const snapshot = await ref.get();
    if (!snapshot.exists) return res.status(404).json({ error: 'conta_suporte_nao_encontrada' });
    await ref.set({
      status: 'bloqueada',
      motivoBloqueio: reason,
      supportSessions: admin.firestore.FieldValue.delete(),
      bloqueadaEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    adminStateCache = null;
    disconnectSupportSockets(accountId);
    await writeSupportAudit(accountId, 'conta_bloqueada_pelo_dono', { reason }).catch((error) => console.error('support audit failed', error));
    const updated = await ref.get();
    return res.json({ ok: true, account: publicSupportAccount(updated.data() || {}, accountId, true) });
  } catch (error) {
    return next(error);
  }
});

const funnelSeen = new Map();
app.post('/api/analytics/event', async (req, res, next) => {
  try {
    const type = cleanText(req.body.type || req.body.tipo, 80);
    if (!type) return res.status(400).json({ error: 'tipo_obrigatorio' });

    const campaign = cleanText(req.body.campaign || req.body.campanha || '', 80);
    const source = cleanText(req.body.source || req.body.origem || 'cliente', 40);
    const rideId = cleanText(req.body.rideId || req.body.corridaId || '', 120);
    const details = req.body.details && typeof req.body.details === 'object' ? req.body.details : {};
    const allowedDetails = {};
    // Economia do banco: o mesmo evento da mesma sessao conta uma vez a cada 30 min.
    const sessaoFunil = cleanText(req.body.sessionId, 80) || onlyDigits(req.body.telefoneCliente) || req.ip;
    const chaveFunil = `${sessaoFunil}:${type}:${rideId}`;
    const vistoFunil = funnelSeen.get(chaveFunil);
    if (vistoFunil && Date.now() - vistoFunil < 30 * 60 * 1000) return res.status(200).json({ ok: true, repetido: true });
    funnelSeen.set(chaveFunil, Date.now());
    if (funnelSeen.size > 8000) funnelSeen.delete(funnelSeen.keys().next().value);

    Object.entries(details).slice(0, 20).forEach(([key, value]) => {
      if (['string', 'number', 'boolean'].includes(typeof value)) {
        allowedDetails[cleanText(key, 40)] = typeof value === 'string' ? cleanText(value, 160) : value;
      }
    });

    await db.collection('eventosFunil').add({
      type,
      source,
      campaign,
      rideId,
      telefoneCliente: onlyDigits(req.body.telefoneCliente).slice(0, 11),
      sessionId: cleanText(req.body.sessionId, 80),
      page: cleanText(req.body.page || req.header('referer') || '', 220),
      userAgent: cleanText(req.header('user-agent') || req.body.userAgent || '', 260),
      details: allowedDetails,
      dia: dateKeySaoPaulo(),
      criadaEm: admin.firestore.FieldValue.serverTimestamp()
    });

    return res.status(201).json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

// Contas de cliente do mototaxi: cada CPF cadastrado tem um documento em customerCpf.
// Usa contagem agregada do Firestore (1 leitura a cada 1000 documentos).
async function customerSignupCounts(now = Date.now()) {
  const todayStart = Date.parse(`${dateKeySaoPaulo(new Date(now))}T00:00:00-03:00`);
  const since = (ms) => db.collection('clientes').where('cadastradaEm', '>=', admin.firestore.Timestamp.fromMillis(ms)).count().get();
  const [total, hoje, semana, mes] = await Promise.all([
    db.collection('customerCpf').count().get(),
    since(todayStart),
    since(todayStart - 6 * 86400000),
    since(todayStart - 29 * 86400000)
  ]);
  return { total: total.data().count, hoje: hoje.data().count, ultimos7: semana.data().count, ultimos30: mes.data().count };
}

app.get('/api/admin/state', assertOwner, async (_req, res, next) => {
  try {
    if (adminStateCache && adminStateCache.expiresAt > Date.now()) {
      return res.json(adminStateCache.payload);
    }
    const full = _req.query?.full === '1';
    const small = { fullReloadMs: 30 * 60 * 1000, force: full };
    const [corridas, corridasCarro, entregas, motoboys, carroMotoristas, depositos, recuperacoesSenhaEmpresa, empresasRaw, eventosFunil, contasSuporteList] = await Promise.all([
      // As corridas mais recentes (antes pegava 500 quaisquer, sem ordem).
      adminCollection('corridas', { limit: 500, orderField: 'criadaEm', updatedField: 'atualizadaEm', force: full }),
      adminCollection('corridasCarro', { limit: 300, orderField: 'criadaEm', updatedField: 'atualizadaEm', force: full }),
      adminCollection('entregas', { limit: 500, orderField: 'criadaEm', updatedField: 'atualizadaEm', force: full }),
      adminCollection('motoboys', { limit: 500, updatedField: 'atualizadoEm', ...small }),
      adminCollection('carroMotoristas', { limit: 300, updatedField: 'atualizadoEm', ...small }),
      adminCollection('depositos', { limit: 300, orderField: 'criadaEm', updatedField: 'atualizadaEm', fullReloadMs: 60 * 60 * 1000, force: full }),
      adminCollection('recuperacoesSenhaEmpresa', { limit: 200, ...small }),
      adminCollection('empresas', { limit: 500, updatedField: 'atualizadaEm', ...small }),
      adminCollection('eventosFunil', { limit: 400, orderField: 'criadaEm', updatedField: 'criadaEm', force: full }).catch(() => []),
      adminCollection('contasSuporte', { limit: 100, ...small }).catch(() => [])
    ]);
    const ttl = full ? 0 : 15 * 60 * 1000;
    const planosAtivados = await adminCached('planosAtivados', ttl, () => db.collection('planosAtivados').where('ativadoEmMs', '>=', Date.now() - 31 * 86400000).limit(300).get()
      .then((snapshot) => snapshot.docs.map((doc) => serializeFirestore({ id: doc.id, ...doc.data() })).sort((a, b) => Number(b.ativadoEmMs || 0) - Number(a.ativadoEmMs || 0))))
      .catch((error) => { console.error('plan activations load failed', error); return []; });
    const indicacoes = await adminCached('indicacoes', ttl, () => db.collection('indicacoes').where('qualificadaEmMs', '>=', Date.now() - 62 * 86400000).limit(1000).get()
      .then((snapshot) => snapshot.docs.map((doc) => serializeFirestore({ id: doc.id, ...doc.data() }))))
      .catch((error) => { console.error('referrals load failed', error); return []; });
    const avaliacoes = await adminCollection('avaliacoesMotoboy', { limit: 300, orderField: 'criadoEmMs', updatedField: 'criadoEmMs', numeric: true, force: full })
      .catch((error) => { console.error('ratings load failed', error); return []; });
    const clientesCadastrados = await adminCached('clientesCadastrados', ttl, () => customerSignupCounts()).catch((error) => {
      console.error('customer signup counts failed', error);
      return null;
    });
    const empresas = empresasRaw.map((empresa) => publicCompany(empresa, empresa.id));
    const contasSuporte = (contasSuporteList || [])
      .map((item) => publicSupportAccount(item, item.id, true))
      .sort((a, b) => timestampMs(b.cadastradaEm) - timestampMs(a.cadastradaEm));
    // O dono ve quem ja conectou o Mercado Pago (so o sim/nao; os tokens nunca saem daqui).
    for (const motoboy of motoboys) motoboy.mercadoPagoConectado = !!motoboy.mercadoPago?.accessToken;
    // Versao e prazo do termo do motoboy: o painel mostra quem ja aceitou a versao atual.
    const termoMotoboy = driverTermsStatus({});
    const payload = withoutSecrets({ ok: true, corridas, corridasCarro, entregas, motoboys, carroMotoristas, depositos, recuperacoesSenhaEmpresa, empresas, eventosFunil, contasSuporte, clientesCadastrados, planosAtivados, avaliacoes, indicacoes, termoMotoboy });
    adminStateCache = { payload, expiresAt: Date.now() + ADMIN_STATE_CACHE_MS };
    return res.json(payload);
  } catch (error) {
    return next(error);
  }
});

// Dono escolhe (ou tira) o motoboy que roda sozinho as entregas de um plano ativado.
app.post('/api/admin/plans/:key/driver', assertOwner, async (req, res, next) => {
  try {
    const key = String(req.params.key || '');
    if (!/^\d{10,11}_[0-9a-z-]{8,40}$/i.test(key)) return res.status(400).json({ error: 'plano_invalido' });
    const cpf = onlyDigits(req.body.cpf);
    if (cpf && cpf.length !== 11) return res.status(400).json({ error: 'cpf_invalido', message: 'Digite os 11 numeros do CPF do motoboy.' });
    const mirrorRef = planActivationRef(key);
    const mirrorSnap = await mirrorRef.get();
    if (!mirrorSnap.exists) return res.status(404).json({ error: 'plano_nao_encontrado' });
    const mirror = mirrorSnap.data() || {};
    let driver = null;
    if (cpf) {
      const driverSnap = await db.collection('motoboys').doc(cpf).get();
      driver = driverSnap.exists ? driverSnap.data() || {} : null;
      if (!driver) return res.status(404).json({ error: 'motoboy_nao_encontrado', message: 'Nao encontrei motoboy com esse CPF.' });
      if (driver.status === 'bloqueado') return res.status(409).json({ error: 'motoboy_bloqueado', message: 'Esse motoboy esta bloqueado.' });
    }
    const assignment = cpf
      ? { motoboyExclusivoCpf: cpf, motoboyExclusivoNome: cleanText(driver.nome || '', 80), motoboyExclusivoTelefone: onlyDigits(driver.telefone), motoboyExclusivoDefinidoEm: admin.firestore.FieldValue.serverTimestamp() }
      : { motoboyExclusivoCpf: admin.firestore.FieldValue.delete(), motoboyExclusivoNome: admin.firestore.FieldValue.delete(), motoboyExclusivoTelefone: admin.firestore.FieldValue.delete(), motoboyExclusivoDefinidoEm: admin.firestore.FieldValue.delete() };
    const batch = db.batch();
    batch.set(mirrorRef, assignment, { merge: true });
    if (mirror.empresaId && mirror.planoDocId) {
      batch.set(db.collection('empresas').doc(mirror.empresaId).collection('planosDiarios').doc(mirror.planoDocId), assignment, { merge: true });
    }
    // Entregas do plano que ainda estao esperando motoboy passam a seguir a escolha.
    const pending = await db.collection('entregas').where('planoAtivacaoChave', '==', key).limit(200).get();
    const updatedIds = [];
    pending.docs.forEach((doc) => {
      if (doc.data()?.status !== 'pendente') return;
      batch.set(doc.ref, cpf
        ? { motoboyExclusivoCpf: cpf, motoboyExclusivoNome: assignment.motoboyExclusivoNome, atualizadaEm: admin.firestore.FieldValue.serverTimestamp() }
        : { motoboyExclusivoCpf: admin.firestore.FieldValue.delete(), motoboyExclusivoNome: admin.firestore.FieldValue.delete(), atualizadaEm: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
      updatedIds.push(doc.id);
    });
    await batch.commit();
    adminStateCache = null;
    // Motoboy fixo: as que estavam esperando ja ficam com ele (aceite automatico + aviso).
    let acceptedDeliveries = 0;
    if (cpf) {
      for (const id of updatedIds) {
        const auto = await autoAcceptPlanDelivery(id).catch((error) => {
          console.error('plan auto accept failed', id, error);
          return { accepted: false };
        });
        if (!auto.accepted) continue;
        acceptedDeliveries += 1;
        notifyDriversAboutDelivery(id, auto.delivery, { onlyReserved: true }).catch((error) => console.error('push plan driver failed', id, error));
      }
    }
    return res.json({ ok: true, motoboy: cpf ? { cpf, nome: assignment.motoboyExclusivoNome } : null, entregasAtualizadas: updatedIds.length, entregasAceitas: acceptedDeliveries });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/admin/companies/password-recovery/:requestId/reset', assertOwner, async (req, res, next) => {
  try {
    const requestId = cleanText(req.params.requestId, 120);
    const newPassword = String(req.body.newPassword || req.body.password || '');
    if (!requestId || newPassword.length < 8) {
      return res.status(400).json({ error: 'senha_nova_invalida', message: 'Digite uma senha nova com pelo menos 8 caracteres.' });
    }

    const requestRef = db.collection('recuperacoesSenhaEmpresa').doc(requestId);
    const auth = passwordHash(newPassword);
    let updatedCompany = null;
    await db.runTransaction(async (tx) => {
      const requestSnap = await tx.get(requestRef);
      if (!requestSnap.exists) {
        const error = new Error('Pedido de recuperacao nao encontrado.');
        error.status = 404;
        error.code = 'recuperacao_nao_encontrada';
        throw error;
      }
      const requestData = requestSnap.data() || {};
      if (requestData.status && requestData.status !== 'pendente') {
        const error = new Error('Este pedido de recuperacao ja foi atendido.');
        error.status = 409;
        error.code = 'recuperacao_ja_atendida';
        throw error;
      }
      const companyId = onlyDigits(requestData.companyId || requestData.telefoneEmpresa);
      const companyRef = companyRefFromPhone(companyId);
      if (!companyRef) {
        const error = new Error('Empresa invalida no pedido de recuperacao.');
        error.status = 400;
        error.code = 'empresa_invalida';
        throw error;
      }
      const companySnap = await tx.get(companyRef);
      if (!companySnap.exists) {
        const error = new Error('Conta da empresa nao existe mais.');
        error.status = 404;
        error.code = 'empresa_nao_encontrada';
        throw error;
      }
      updatedCompany = publicCompany(companySnap.data() || {}, companyRef.id);
      tx.set(companyRef, {
        passwordSalt: auth.salt,
        passwordHash: auth.hash,
        companySessions: admin.firestore.FieldValue.delete(),
        sessionTokenHash: admin.firestore.FieldValue.delete(),
        sessionIssuedAtMs: admin.firestore.FieldValue.delete(),
        sessionExpiresAtMs: admin.firestore.FieldValue.delete(),
        senhaAlteradaEm: admin.firestore.FieldValue.serverTimestamp(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      tx.set(requestRef, {
        status: 'concluida',
        concluidaEm: admin.firestore.FieldValue.serverTimestamp(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
    });

    return res.json({ ok: true, company: updatedCompany });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/admin/companies/:companyId/approve', assertOwner, async (req, res, next) => {
  try {
    const companyRef = companyRefFromPhone(req.params.companyId);
    if (!companyRef) return res.status(400).json({ error: 'empresa_invalida', message: 'Empresa invalida.' });

    const snap = await companyRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'empresa_nao_encontrada', message: 'Empresa nao encontrada.' });

    await companyRef.set({
      status: 'aprovada',
      aprovadaEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    adminStateCache = null;

    const updated = await companyRef.get();
    return res.json({ ok: true, company: publicCompany(updated.data() || {}, companyRef.id) });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/admin/companies/:companyId/block', assertOwner, async (req, res, next) => {
  try {
    const companyRef = companyRefFromPhone(req.params.companyId);
    if (!companyRef) return res.status(400).json({ error: 'empresa_invalida', message: 'Empresa invalida.' });

    const reason = cleanText(req.body.reason || 'Bloqueada pelo dono', 250);
    const snap = await companyRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'empresa_nao_encontrada', message: 'Empresa nao encontrada.' });

    await companyRef.set({
      status: 'bloqueada',
      motivoBloqueio: reason,
      bloqueadaEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    adminStateCache = null;

    const updated = await companyRef.get();
    return res.json({ ok: true, company: publicCompany(updated.data() || {}, companyRef.id) });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/admin/companies/:companyId/balance', assertOwner, async (req, res, next) => {
  try {
    const companyRef = companyRefFromPhone(req.params.companyId);
    if (!companyRef) return res.status(400).json({ error: 'empresa_invalida', message: 'Empresa invalida.' });

    const requestedBalance = Number(req.body?.saldo);
    const reason = cleanText(req.body?.reason || req.body?.motivo, 250);
    if (!Number.isFinite(requestedBalance) || requestedBalance < 0 || requestedBalance > 1000000) {
      return res.status(400).json({ error: 'saldo_invalido', message: 'Informe um saldo entre R$ 0,00 e R$ 1.000.000,00.' });
    }
    if (!reason) {
      return res.status(400).json({ error: 'motivo_obrigatorio', message: 'Informe o motivo do ajuste de saldo.' });
    }

    let result;
    await db.runTransaction(async (tx) => {
      const companySnap = await tx.get(companyRef);
      if (!companySnap.exists) {
        const error = new Error('Empresa nao encontrada.');
        error.status = 404;
        error.code = 'empresa_nao_encontrada';
        throw error;
      }

      const before = companyBalance(companySnap.data() || {});
      const nextBalance = money(requestedBalance);
      if (nextBalance < before.reservado) {
        const error = new Error(`O saldo nao pode ficar abaixo do valor reservado de R$ ${before.reservado.toFixed(2).replace('.', ',')}.`);
        error.status = 409;
        error.code = 'saldo_abaixo_do_reservado';
        throw error;
      }

      const difference = money(nextBalance - before.saldo);
      tx.set(companyRef, {
        saldo: nextBalance,
        reservado: before.reservado,
        ultimoAjusteSaldoMotivo: reason,
        ultimoAjusteSaldoEm: admin.firestore.FieldValue.serverTimestamp(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      tx.set(ledgerRef(companyRef.id), {
        tipo: difference >= 0 ? 'credito' : 'debito',
        origem: 'ajuste_manual_dono',
        valor: money(Math.abs(difference)),
        diferenca: difference,
        saldoAntes: before.saldo,
        saldoDepois: nextBalance,
        reservado: before.reservado,
        motivo: reason,
        criadoPor: 'dono',
        criadoEm: admin.firestore.FieldValue.serverTimestamp()
      });
      result = {
        saldo: nextBalance,
        reservado: before.reservado,
        disponivel: money(nextBalance - before.reservado),
        diferenca: difference
      };
    });

    return res.json({ ok: true, ...result });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/admin/rides/:rideId/cancel', assertOwner, async (req, res, next) => {
  try {
    const rideId = String(req.params.rideId || '').trim();
    const motivo = cleanText(req.body.reason || req.body.motivo, 180);
    if (!rideId || !motivo) return res.status(400).json({ error: 'motivo_obrigatorio' });
    await db.collection('corridas').doc(rideId).update({
      status: 'cancelada',
      rastreamentoAtivo: false,
      motoboyLocalizacao: admin.firestore.FieldValue.delete(),
      localizacaoAtualizadaEm: admin.firestore.FieldValue.delete(),
      motivoCancelamento: motivo,
      canceladoPor: 'Dono',
      canceladoEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    });
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/admin/rides/:rideId/payment/presential/approve', assertOwner, async (req, res, next) => {
  try {
    const rideRef = db.collection('corridas').doc(String(req.params.rideId || ''));
    await db.runTransaction(async (tx) => {
      const rideSnap = await tx.get(rideRef);
      if (!rideSnap.exists) {
        const error = new Error('Corrida nao encontrada.');
        error.status = 404;
        throw error;
      }
      const ride = rideSnap.data() || {};
      if (ride.status === 'cancelada') {
        const error = new Error('Corrida cancelada nao pode ter pagamento aprovado.');
        error.status = 409;
        throw error;
      }
      if (!ride.pagamento?.presencialManual?.codigo) {
        const error = new Error('Esta corrida nao tem pagamento presencial informado.');
        error.status = 400;
        throw error;
      }
      tx.set(rideRef, {
        pagamento: {
          ...(ride.pagamento || {}),
          provider: ride.pagamento?.provider || 'mercadopago',
          status: 'approved',
          valido: true,
          aprovadoManualEm: admin.firestore.FieldValue.serverTimestamp(),
          aprovadoManualPor: 'dono'
        },
        pagamentoConfirmadoEm: admin.firestore.FieldValue.serverTimestamp(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
    });
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/admin/drivers/:cpf/block', assertOwner, async (req, res, next) => {
  try {
    const cpf = onlyDigits(req.params.cpf);
    const motivo = cleanText(req.body.reason || req.body.motivo || 'Bloqueado pelo dono', 180);
    if (cpf.length !== 11) return res.status(400).json({ error: 'cpf_invalido' });
    const driverRef = db.collection('motoboys').doc(cpf);
    const snap = await driverRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'motoboy_nao_encontrado' });
    await driverRef.set({
      status: 'bloqueado',
      motivoBloqueio: motivo,
      bloqueadoEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    clearDriverProofCache(cpf);
    driverAvailabilitySocket.revoke(cpf);
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/admin/drivers/:cpf/unblock', assertOwner, async (req, res, next) => {
  try {
    const cpf = onlyDigits(req.params.cpf);
    if (cpf.length !== 11) return res.status(400).json({ error: 'cpf_invalido' });
    const driverRef = db.collection('motoboys').doc(cpf);
    const snap = await driverRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'motoboy_nao_encontrado' });
    await driverRef.set({
      status: 'ativo',
      motivoBloqueio: admin.firestore.FieldValue.delete(),
      desbloqueadoEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    clearDriverProofCache(cpf);
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/admin/car/drivers/:cpf/approve', assertOwner, async (req, res, next) => {
  try {
    const cpf = onlyDigits(req.params.cpf);
    const ref = db.collection('carroMotoristas').doc(cpf);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'cadastro_carro_nao_encontrado' });
    const car = snap.data() || {};
    if (!car.modelo || !car.ano || !car.placa || !car.cor || !validDriverDocument(car.crlvFoto) || !validDriverPhoto(car.fotoCarro)) {
      return res.status(409).json({ error: 'cadastro_carro_incompleto', message: 'Modelo, ano, placa, cor e fotos sao obrigatorios.' });
    }
    await ref.set({
      status: 'aprovado',
      motivoBloqueio: admin.firestore.FieldValue.delete(),
      aprovadoEm: admin.firestore.FieldValue.serverTimestamp(),
      aprovadoPor: 'dono',
      atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    clearCarDriverCache(cpf);
    adminStateCache = null;
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/admin/car/drivers/:cpf/block', assertOwner, async (req, res, next) => {
  try {
    const cpf = onlyDigits(req.params.cpf);
    const motivo = cleanText(req.body.reason || 'Bloqueado pelo dono', 180);
    const ref = db.collection('carroMotoristas').doc(cpf);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'cadastro_carro_nao_encontrado' });
    await ref.set({
      status: 'bloqueado',
      online: false,
      motivoBloqueio: motivo,
      bloqueadoEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    clearCarDriverCache(cpf);
    adminStateCache = null;
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

// ---------- Login seguro do motoboy (chave por celular + codigo no WhatsApp) ----------
const driverSessionsApi = createDriverSessions({
  db,
  admin,
  hashSecret,
  safeEqual,
  sendText: (number, text) => sendEvolutionText(number, text),
  reviewLogin: () => process.env.DRIVER_REVIEW_LOGIN || ''
});

const driverOtpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'muitas_tentativas_login', message: 'Muitas tentativas. Aguarde 15 minutos antes de tentar novamente.' }
});

// O que o app do motoboy precisa do proprio cadastro (nunca tokens, sessoes ou senhas).
function driverAppProfile(driver = {}, cpf = '') {
  return {
    nome: cleanText(driver.nome, 80),
    cpf: onlyDigits(driver.cpf || cpf),
    cnh: onlyDigits(driver.cnh),
    telefone: onlyDigits(driver.telefone),
    fotoMotoboy: driver.fotoMotoboy || '',
    motoModelo: cleanText(driver.motoModelo, 60),
    motoAno: onlyDigits(driver.motoAno),
    motoPlaca: cleanText(driver.motoPlaca, 12),
    crlvFoto: driver.crlvFoto || '',
    cidadesAtivas: driverRideCities(driver),
    servicosAtivos: driverServices(driver),
    termo: driverTermsStatus(driver)
  };
}

function driverBlockedResponse(driver = {}) {
  const pendente = !!driver.aguardandoAprovacaoEm && /aguardando aprovacao/i.test(String(driver.motivoBloqueio || ''));
  return pendente
    ? { error: 'motoboy_aguardando_aprovacao', message: 'Seu cadastro ainda está com o dono para conferir os documentos. Assim que ele liberar, o app entra sozinho.' }
    : { error: 'motoboy_bloqueado', message: 'Seu cadastro está bloqueado pelo dono. Fale com o suporte MotoJá.' };
}

app.post('/api/drivers/otp/request', driverOtpLimiter, async (req, res, next) => {
  try {
    return res.json(await driverSessionsApi.requestCode({ cpf: req.body.cpf, telefone: req.body.telefone }));
  } catch (error) {
    return next(error);
  }
});

app.post('/api/drivers/otp/verify', authLimiter, async (req, res, next) => {
  try {
    const result = await driverSessionsApi.verifyCode({ cpf: req.body.cpf, code: req.body.code, aparelho: req.get('user-agent') });
    if (result.novo) return res.json({ ok: true, novo: true, verificationToken: result.verificationToken });
    clearDriverProofCache(onlyDigits(req.body.cpf));
    const driver = result.driver || {};
    if (driver.status === 'bloqueado') {
      return res.status(403).json({ ...driverBlockedResponse(driver), driverToken: result.driverToken });
    }
    return res.json({ ok: true, novo: false, driverToken: result.driverToken, ...driverAppProfile(driver, onlyDigits(req.body.cpf)) });
  } catch (error) {
    return next(error);
  }
});

// App antigo (guardou CNH + telefone): troca por uma chave na primeira abertura.
app.post('/api/drivers/session/upgrade', authLimiter, async (req, res, next) => {
  try {
    const cpf = onlyDigits(req.body.driverCpf);
    if (cpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    const result = await driverSessionsApi.upgradeLegacy(cpf, req.body, { assertLegacyProof: assertLegacyDriverProof, aparelho: req.get('user-agent') });
    clearDriverProofCache(cpf);
    return res.json(result);
  } catch (error) {
    return next(error);
  }
});

// Botoes "Moto táxi" e "Entregas": sem "servicos" no corpo so le; com, troca.
// Pelo menos um fica ligado (para nao receber nada, o motoboy usa Pausar).
app.post('/api/drivers/:cpf/services', async (req, res, next) => {
  try {
    const cpf = onlyDigits(req.params.cpf);
    if (cpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    const driver = await getDriverWithProof(cpf, req.body);
    const pedido = req.body.servicos;
    if (!pedido || typeof pedido !== 'object') return res.json({ ok: true, servicosAtivos: driverServices(driver) });
    const servicosAtivos = { corrida: pedido.corrida !== false, entrega: pedido.entrega !== false };
    if (!servicosAtivos.corrida && !servicosAtivos.entrega) {
      return res.status(400).json({ error: 'servico_obrigatorio', message: 'Deixe pelo menos um ligado. Para parar de receber, toque em Pausar.', servicosAtivos: driverServices(driver) });
    }
    await db.collection('motoboys').doc(cpf).set({ servicosAtivos, atualizadoEm: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    clearDriverProofCache(cpf);
    return res.json({ ok: true, servicosAtivos });
  } catch (error) {
    return next(error);
  }
});

// Abertura do app com a chave: devolve o proprio cadastro.
app.post('/api/drivers/:cpf/me', async (req, res, next) => {
  try {
    const cpf = onlyDigits(req.params.cpf);
    if (cpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    const snap = await db.collection('motoboys').doc(cpf).get();
    if (!snap.exists) return res.status(404).json({ error: 'motoboy_nao_cadastrado', message: 'Motoboy não cadastrado.' });
    const driver = snap.data() || {};
    assertDriverProof(driver, req.body, { requireSession: true });
    if (driver.status === 'bloqueado') return res.status(403).json(driverBlockedResponse(driver));
    // "Ultimo acesso" no maximo 1 vez por hora (antes gravava a cada vez que abria o app).
    if (Date.now() - timestampMs(driver.ultimoAcesso) > 60 * 60 * 1000) {
      await snap.ref.set({ ultimoAcesso: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    }
    return res.json({ ok: true, ...driverAppProfile(driver, cpf) });
  } catch (error) {
    return next(error);
  }
});

// Dono: derruba o acesso de todos os celulares do motoboy (celular perdido, suspeita).
app.post('/api/admin/drivers/:cpf/sessions/revoke', assertOwner, async (req, res, next) => {
  try {
    const cpf = onlyDigits(req.params.cpf);
    if (cpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    await driverSessionsApi.revokeAll(cpf);
    clearDriverProofCache(cpf);
    adminStateCache = null;
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

// Termo do Motoboy Parceiro: grava a prova do aceite (data, versao, IP e aparelho) num documento
// proprio, que nao muda depois, e marca a versao no cadastro. Duas gravacoes por motoboy por versao.
async function saveDriverTermsAcceptance(cpf, req, origem) {
  const prova = driverTermsRecord({ cpf, ip: req.ip, aparelho: req.get('user-agent'), origem });
  const aceitoEm = admin.firestore.FieldValue.serverTimestamp();
  await db.collection('termosMotoboy').doc(`${prova.cpf}_${prova.versao}`).set({ ...prova, aceitoEm });
  return { termoVersao: prova.versao, termoAceitoEm: aceitoEm };
}

app.post('/api/drivers/:cpf/termo', authLimiter, async (req, res, next) => {
  try {
    const cpf = onlyDigits(req.params.cpf);
    if (cpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    const driver = await getDriverWithProof(cpf, req.body, { requireSession: true });
    if (String(req.body.versao || '') !== DRIVER_TERMS_VERSION) {
      return res.status(409).json({ error: 'termo_desatualizado', message: 'O termo foi atualizado. Feche e abra o app para ler a versão nova.', termo: driverTermsStatus(driver) });
    }
    if (driverTermsStatus(driver).aceito) return res.json({ ok: true, termo: driverTermsStatus(driver) });
    const marca = await saveDriverTermsAcceptance(cpf, req, 'app');
    await db.collection('motoboys').doc(cpf).set(marca, { merge: true });
    clearDriverProofCache(cpf);
    // O painel do dono mostra o aceite na proxima carga (rele so este motoboy).
    adminStateCache = null;
    markAdminRefetch('motoboys', cpf);
    return res.json({ ok: true, termo: driverTermsStatus({ termoVersao: DRIVER_TERMS_VERSION }) });
  } catch (error) {
    return next(error);
  }
});

// Exclusao de conta do motoboy (exigida pelo Google Play). Bloqueia se houver corrida
// em andamento ou repasse a receber; o cadastro sai do ar e as sessoes morrem junto.
app.post('/api/drivers/:cpf/excluir-conta', authLimiter, async (req, res, next) => {
  try {
    const cpf = onlyDigits(req.params.cpf);
    if (cpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    await getDriverWithProof(cpf, req.body, { requireSession: true });
    const [corridas, entregas, corridasCarro, repasses] = await Promise.all([
      activeJobsSnapshot('corridas', (job) => onlyDigits(job.motoboyCpf) === cpf && ['aceita', 'retirada'].includes(job.status), () => db.collection('corridas').where('motoboyCpf', '==', cpf).where('status', 'in', ['aceita', 'retirada']).limit(1).get()),
      activeJobsSnapshot('entregas', (job) => onlyDigits(job.motoboyCpf) === cpf && ['aceita', 'retirada'].includes(job.status), () => db.collection('entregas').where('motoboyCpf', '==', cpf).where('status', 'in', ['aceita', 'retirada']).limit(1).get()),
      activeJobsSnapshot('corridasCarro', (job) => onlyDigits(job.motoristaCpf) === cpf && ['aceita', 'motorista_chegou', 'em_andamento'].includes(job.status), () => db.collection('corridasCarro').where('motoristaCpf', '==', cpf).where('status', 'in', ['aceita', 'motorista_chegou', 'em_andamento']).limit(1).get()),
      db.collection('repassesMotoboy').where('motoboyCpf', '==', cpf).where('status', '==', 'a_pagar').limit(1).get()
    ]);
    if (!corridas.empty || !entregas.empty || !corridasCarro.empty) {
      return res.status(409).json({ error: 'exclusao_bloqueada', message: 'Você tem corrida ou entrega em andamento. Termine antes de excluir a conta.' });
    }
    if (!repasses.empty) {
      return res.status(409).json({ error: 'exclusao_bloqueada', message: 'Você ainda tem repasse a receber. Espere o pagamento antes de excluir a conta.' });
    }
    // Cadastro de carro (CarroJá) do mesmo CPF: documentos e fotos saem junto.
    await db.collection('carroMotoristas').doc(cpf).delete();
    await db.collection('motoboys').doc(cpf).delete();
    clearCarDriverCache(cpf);
    clearDriverProofCache(cpf);
    adminStateCache = null;
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/drivers/register', authLimiter, async (req, res, next) => {
  try {
    const cpf = onlyDigits(req.body.cpf);
    if (cpf.length !== 11) {
      return res.status(400).json({ error: 'cpf_invalido' });
    }

    const driverRef = db.collection('motoboys').doc(cpf);
    const driverSnap = await driverRef.get();
    const savedDriver = driverSnap.exists ? driverSnap.data() || {} : {};
    // Quem pode mexer neste cadastro:
    // - cadastro novo: WhatsApp confirmado com o codigo (verificationToken, conferido no fim);
    // - ja cadastrado: a chave do celular. O app antigo (senha + CNH + telefone DIGITADOS)
    //   so na transicao e so sem chave. Nunca completa CNH/telefone pelo cadastro salvo:
    //   antes, CPF + senha publica devolviam a CNH e o telefone do motoboy.
    const viaSessao = driverSnap.exists && driverSessionValid(savedDriver, req.body.driverToken, hashSecret, safeEqual);
    if (driverSnap.exists && !viaSessao) {
      if (req.body.driverToken) {
        return res.status(401).json({ error: 'sessao_motoboy_invalida', message: 'Seu acesso neste celular expirou. Entre de novo com o código do WhatsApp.' });
      }
      if (!legacyProofAllowed(savedDriver) || !isValidDriverPassword(String(req.body.password || ''))) {
        return res.status(401).json({ error: 'sessao_motoboy_obrigatoria', message: 'Entre de novo: toque em "Já sou cadastrado" e receba o código no WhatsApp.' });
      }
      if (onlyDigits(req.body.cnh) !== onlyDigits(savedDriver.cnh) || onlyDigits(req.body.telefone) !== onlyDigits(savedDriver.telefone)) {
        return res.status(409).json({ error: 'cadastro_ja_existe', message: 'CPF ja cadastrado com outros dados. Fale com o dono para conferir.' });
      }
    }
    const nome = cleanText(viaSessao ? savedDriver.nome : req.body.nome || savedDriver.nome, 80);
    const cnh = onlyDigits(viaSessao ? savedDriver.cnh : req.body.cnh);
    const telefone = onlyDigits(viaSessao ? savedDriver.telefone : req.body.telefone);
    const fotoMotoboy = validDriverPhoto(req.body.fotoMotoboy) || savedDriver.fotoMotoboy || '';
    const motoModelo = cleanText(req.body.motoModelo || savedDriver.motoModelo, 60);
    const motoAno = onlyDigits(req.body.motoAno || savedDriver.motoAno);
    const motoPlaca = cleanText(req.body.motoPlaca || savedDriver.motoPlaca, 12).toUpperCase().replace(/[^A-Z0-9]/g, '');
    const crlvFoto = validDriverDocument(req.body.crlvFoto) || savedDriver.crlvFoto || '';

    if (!nome || cpf.length !== 11 || cnh.length !== 11 || telefone.length < 10 || telefone.length > 11) {
      return res.status(400).json({ error: 'dados_invalidos' });
    }
    if (!motoModelo || !/^(19|20)\d{2}$/.test(motoAno) || motoPlaca.length < 7) {
      return res.status(400).json({
        error: 'dados_moto_invalidos',
        message: 'Preencha modelo, ano e placa da moto para liberar o acesso.'
      });
    }

    if (driverSnap.exists) {
      const driver = driverSnap.data() || {};
      if (driver.status === 'bloqueado') {
        return res.status(403).json({
          error: 'motoboy_bloqueado',
          message: 'Seu cadastro esta bloqueado pelo dono. Fale com o suporte MotoJa.'
        });
      }
      const savedCnh = onlyDigits(driver.cnh);
      const savedPhone = onlyDigits(driver.telefone);
      const savedName = normalizedPersonName(driver.nome);
      const givenName = normalizedPersonName(nome);
      if ((savedCnh && savedCnh !== cnh) || (savedPhone && savedPhone !== telefone) || (savedName && givenName && savedName !== givenName)) {
        return res.status(409).json({
          error: 'cadastro_ja_existe',
          message: 'CPF ja cadastrado com outros dados. Fale com o dono para conferir.'
        });
      }
      if (!driver.fotoMotoboy && !fotoMotoboy) {
        return res.status(400).json({
          error: 'foto_obrigatoria',
          message: 'Envie uma foto do rosto para liberar o acesso do motoboy.'
        });
      }
      if (!driver.crlvFoto && !crlvFoto) {
        return res.status(400).json({
          error: 'crlv_obrigatorio',
          message: 'Envie uma foto do CRLV/documento da moto para liberar o acesso do motoboy.'
        });
      }
    } else if (!fotoMotoboy) {
      return res.status(400).json({
        error: 'foto_obrigatoria',
        message: 'Envie uma foto do rosto para cadastrar o motoboy.'
      });
    } else if (!crlvFoto) {
      return res.status(400).json({
        error: 'crlv_obrigatorio',
        message: 'Envie uma foto do CRLV/documento da moto para cadastrar o motoboy.'
      });
    }

    const newDriver = !driverSnap.exists;
    if (newDriver && String(req.body.aceiteTermo || '') !== DRIVER_TERMS_VERSION) {
      return res.status(400).json({
        error: 'termo_obrigatorio',
        message: 'Para se cadastrar, leia e aceite o Termo do Motoboy Parceiro. Se o app não mostrou o termo, feche e abra de novo.'
      });
    }
    const driverData = {
      nome,
      cpf,
      cnh,
      telefone,
      motoModelo,
      motoAno,
      motoPlaca,
      status: newDriver ? 'bloqueado' : (savedDriver.status || 'ativo'),
      cidadesAtivas: driverRideCities(savedDriver),
      ultimoAcesso: admin.firestore.FieldValue.serverTimestamp(),
      atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
    };
    if (newDriver) {
      driverData.motivoBloqueio = 'Cadastro novo aguardando aprovacao do dono';
      driverData.aguardandoAprovacaoEm = admin.firestore.FieldValue.serverTimestamp();
    }
    if (fotoMotoboy) {
      driverData.fotoMotoboy = fotoMotoboy;
      driverData.fotoAtualizadaEm = admin.firestore.FieldValue.serverTimestamp();
    }
    if (crlvFoto) {
      driverData.crlvFoto = crlvFoto;
      driverData.crlvAtualizadoEm = admin.firestore.FieldValue.serverTimestamp();
    }

    // Cadastro novo so com o WhatsApp confirmado pelo codigo (e o mesmo numero do cadastro).
    if (newDriver) await driverSessionsApi.consumeVerification(cpf, req.body.verificationToken, telefone);
    if (newDriver) Object.assign(driverData, await saveDriverTermsAcceptance(cpf, req, 'cadastro'));

    await driverRef.set(driverData, { merge: true });

    if (newDriver) {
      clearDriverProofCache(cpf);
      // O celular ja fica com a chave: quando o dono liberar, o app entra sozinho.
      const session = await driverSessionsApi.issueSession(cpf, { aparelho: req.get('user-agent') });
      return res.status(202).json({
        ok: false,
        pendente: true,
        error: 'motoboy_aguardando_aprovacao',
        driverToken: session.token,
        message: 'Cadastro recebido. Aguarde o dono conferir seus documentos e liberar seu acesso.'
      });
    }

    return res.json({
      ok: true,
      nome,
      cpf,
      cnh,
      telefone,
      fotoMotoboy,
      motoModelo,
      motoAno,
      motoPlaca,
      crlvFoto,
      cidadesAtivas: driverRideCities(savedDriver)
    });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/drivers/:cpf/car/status', authLimiter, async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.params.cpf);
    const driver = await getDriverWithProof(driverCpf, req.body);
    const car = await getCarDriverProfile(driverCpf, driver);
    return res.json({ ok: true, carDriver: publicCarDriver(driver, driverCpf, car) });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/drivers/:cpf/car/register', authLimiter, async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.params.cpf);
    const driver = await getDriverWithProof(driverCpf, req.body);
    const previous = await getCarDriverProfile(driverCpf, driver);
    const modelo = cleanText(req.body.modelo, 80);
    const ano = onlyDigits(req.body.ano).slice(0, 4);
    const placa = cleanText(req.body.placa, 8).toUpperCase().replace(/[^A-Z0-9]/g, '');
    const cor = cleanText(req.body.cor, 40);
    const cidadeBase = cleanText(req.body.cidadeBase, 80);
    const fotoCarro = validDriverPhoto(req.body.fotoCarro);
    const crlvFoto = validDriverDocument(req.body.crlvFoto);
    if (!modelo || !/^(19|20)\d{2}$/.test(ano) || placa.length < 7 || !cor || !cidadeBase || !fotoCarro || !crlvFoto) {
      return res.status(400).json({
        error: 'dados_carro_invalidos',
        message: 'Preencha modelo, ano, placa, cor, cidade e envie as fotos do carro e do CRLV.'
      });
    }
    const changed = [modelo, ano, placa, cor, cidadeBase, fotoCarro, crlvFoto]
      .some((value, index) => String(value) !== String([
        previous.modelo, previous.ano, previous.placa, previous.cor,
        previous.cidadeBase, previous.fotoCarro, previous.crlvFoto
      ][index] || ''));
    const status = changed || carDriverStatus(previous) === 'nao_cadastrado'
      ? 'aguardando_aprovacao'
      : carDriverStatus(previous);
    const car = {
      modelo,
      ano,
      placa,
      cor,
      cidadeBase,
      fotoCarro,
      crlvFoto,
      status,
      online: status === 'aprovado' && previous.online === true,
      motoristaCpf: driverCpf,
      motoristaNome: cleanText(driver.nome, 80),
      motoristaTelefone: onlyDigits(driver.telefone).slice(0, 11),
      cadastradoEm: previous.cadastradoEm || admin.firestore.FieldValue.serverTimestamp(),
      atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
    };
    await db.collection('carroMotoristas').doc(driverCpf).set(car, { merge: true });
    clearCarDriverCache(driverCpf);
    adminStateCache = null;
    sendEvolutionText(OWNER_WHATSAPP, `Nexus CarroJa: ${driver.nome || 'Motorista'} cadastrou o carro ${modelo} ${placa}. Confira e aprove no Painel do Dono.`)
      .catch((error) => console.error('car registration whatsapp failed', error));
    return res.status(201).json({ ok: true, carDriver: publicCarDriver({ ...driver, carro: car }, driverCpf) });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/drivers/:cpf/car/online', authLimiter, async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.params.cpf);
    const driver = await getApprovedCarDriver(driverCpf, req.body);
    const online = req.body.online === true;
    if (online && !driver.mercadoPago?.accessToken) {
      return res.status(409).json({
        error: 'motorista_sem_mercado_pago',
        message: 'Conecte sua conta Mercado Pago no Painel do Motoboy antes de ficar online para corridas de carro.'
      });
    }
    await db.collection('carroMotoristas').doc(driverCpf).set({
      online,
      onlineAtualizadoEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    clearCarDriverCache(driverCpf);
    return res.json({ ok: true, online });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/drivers/:cpf/car/jobs', createRideLimiter, async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.params.cpf);
    const driver = await getApprovedCarDriver(driverCpf, req.body);
    const scope = req.body.scope === 'mine' ? 'mine' : 'pending';
    if (scope === 'pending' && driver.carro?.online !== true) {
      return res.json({ ok: true, jobs: [], carDriver: publicCarDriver(driver, driverCpf) });
    }
    let snapshot;
    // Antes "minhas" lia ate 25 corridas do motorista (tambem as antigas) a cada 20 s.
    if (scope === 'mine') {
      snapshot = await activeJobsSnapshot('corridasCarro', (job) => onlyDigits(job.motoristaCpf) === driverCpf && job.status !== 'pendente',
        () => db.collection('corridasCarro').where('motoristaCpf', '==', driverCpf).limit(25).get());
    } else {
      snapshot = await activeJobsSnapshot('corridasCarro', (job) => job.status === 'pendente',
        () => db.collection('corridasCarro').where('status', '==', 'pendente').limit(25).get());
    }
    const allowedMine = new Set(['aceita', 'motorista_chegou', 'em_andamento']);
    const jobs = snapshot.docs
      .map((doc) => ({ id: doc.id, ...serializeFirestore(doc.data()) }))
      .filter((job) => scope === 'pending' ? job.status === 'pendente' : allowedMine.has(job.status))
      .sort((a, b) => Number(b.criadaEm?.seconds || 0) - Number(a.criadaEm?.seconds || 0))
      .map((job) => ({
        id: job.id,
        status: job.status,
        origem: job.origemEncontrada || job.origem,
        destino: job.destinoEncontrado || job.destino,
        cidadeOperacao: job.cidadeOperacao || '',
        observacao: job.observacao || '',
        km: Number(job.km || 0),
        valor: money(job.valor),
        motoristaRecebe: money(job.driverAmount || carRideSplit(job.valor).driverAmount),
        tarifaLabel: job.tarifaLabel || '',
        pagamentoModo: job.pagamentoModo || 'pix',
        pagamentoStatus: String(job.pagamento?.status || ''),
        pagamentoAprovado: job.pagamento?.status === 'approved' && job.pagamento?.valido === true,
        passageiro: scope === 'mine' ? cleanText(job.passageiroNome, 80) : '',
        passageiroTelefone: scope === 'mine' ? onlyDigits(job.passageiroTelefone).slice(0, 11) : '',
        criadaEm: job.criadaEm || null
      }));
    return res.json({ ok: true, jobs, carDriver: publicCarDriver(driver, driverCpf) });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/drivers/:cpf/cities/status', async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.params.cpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    const driver = await getDriverWithProof(driverCpf, req.body);
    return res.json({ ok: true, cidadesAtivas: driverRideCities(driver) });
  } catch (error) {
    return next(error);
  }
});

// Leitura reserva do endereco na foto da nota: o celular do motoboy tenta primeiro.
// Usa o Gemini so com a chave Free Tier ativa no painel e dentro do limite gratis; depois para.
app.post('/api/drivers/:cpf/ler-nota', createRideLimiter, async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.params.cpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    await getDriverWithProof(driverCpf, req.body);
    const match = String(req.body?.imagem || '').match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
    if (!match || match[2].length > 2500000) return res.status(400).json({ error: 'foto_invalida', message: 'Foto inválida. Tire outra foto da nota ou digite o endereço.' });
    const settings = await supportAutomation.config();
    const naoLeu = 'Não consegui ler o endereço na foto. Tente de novo mais perto e com luz, ou digite o endereço.';
    if (!settings.geminiEnabled || !settings.geminiFreeTierConfirmed || !settings.geminiKeyEncrypted) {
      return res.status(503).json({ error: 'leitura_reserva_desligada', message: naoLeu });
    }
    const result = await receiptReader.read({ apiKey: decryptSecretSafe(settings.geminiKeyEncrypted), model: settings.geminiModel || GEMINI_DEFAULT_MODEL, image: { mimeType: match[1], data: match[2] } });
    if (result.enderecos.length) return res.json({ ok: true, enderecos: result.enderecos });
    const limite = result.reason === 'quota' || result.reason === 'local_limit';
    return res.status(limite ? 429 : 422).json({ error: limite ? 'leitura_reserva_sem_limite' : 'endereco_nao_lido', message: limite ? 'A leitura reserva atingiu o limite grátis de hoje. Digite o endereço da nota.' : naoLeu });
  } catch (error) {
    return next(error);
  }
});

// A cidade agora vem do GPS (location-city); a escolha manual antiga nao muda mais nada.
app.post('/api/drivers/:cpf/cities', async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.params.cpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    const driver = await getDriverWithProof(driverCpf, req.body);
    return res.json({ ok: true, cidadesAtivas: driverRideCities(driver) });
  } catch (error) {
    return next(error);
  }
});

// Ao ficar Disponivel (e de tempos em tempos depois) o app manda o GPS do motoboy;
// a cidade mais proxima passa a ser a unica de onde ele recebe e aceita servicos.
app.post('/api/drivers/:cpf/location-city', async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.params.cpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    const driverAtual = await getDriverWithProof(driverCpf, req.body);
    const point = { lat: Number(req.body?.lat), lon: Number(req.body?.lon) };
    if (!Number.isFinite(point.lat) || !Number.isFinite(point.lon) || Math.abs(point.lat) > 90 || Math.abs(point.lon) > 180 || (!point.lat && !point.lon)) {
      return res.status(400).json({ error: 'localizacao_invalida', message: 'Nao recebi a sua localizacao. Libere o GPS e tente de novo.' });
    }
    // O motoboy precisa estar DENTRO de uma cidade atendida (nao so perto dela): de
    // Limeira, por exemplo, Araras e a mais proxima, mas ele nao atende de la.
    const city = coordinateDistanceKm(point, ESTIVA_GERBI_CENTER) <= 8 ? 'conchal' : servedCityWithin(point, DRIVER_CITY_KM);
    // Economia do banco: o app confere a cidade a cada 5 min. So grava quando a cidade MUDA, e
    // so apaga o guardado DESTE motoboy (antes apagava o de todos, e cada motoboy relia o cadastro
    // no banco: ~80 leituras por minuto com 20 motoboys Disponiveis).
    const mesmaCidade = (gps, ativas) => driverAtual.cidadeGps === gps
      && SERVED_CITIES.every((k) => !!driverAtual.cidadesAtivas?.[k] === ativas[k]);
    if (!city) {
      const nenhuma = noServedCities();
      if (!mesmaCidade('fora', nenhuma)) {
        await db.collection('motoboys').doc(driverCpf).set({
          cidadeGps: 'fora', cidadeGpsEm: admin.firestore.FieldValue.serverTimestamp(), cidadesAtivas: nenhuma,
          atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
        clearDriverProofCache(driverCpf);
      }
      driverAvailability.cities(driverCpf, nenhuma);
      return res.status(422).json({ error: 'fora_da_area', message: `Você está fora da área atendida (${SERVED_CITIES_TEXT}). As chamadas voltam quando você estiver em uma dessas cidades.` });
    }
    const cidadesAtivas = onlyServedCity(city);
    if (!mesmaCidade(city, cidadesAtivas)) {
      await db.collection('motoboys').doc(driverCpf).set({
        cidadeGps: city,
        cidadeGpsEm: admin.firestore.FieldValue.serverTimestamp(),
        cidadesAtivas,
        atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      clearDriverProofCache(driverCpf);
    }
    driverAvailability.cities(driverCpf, cidadesAtivas);
    return res.json({ ok: true, cidade: city, label: rideCityLabel(city), cidadesAtivas });
  } catch (error) {
    return next(error);
  }
});

// ---------- SOS do motoboy (botao de emergencia do Perfil) ----------
// Manda no grupo de WhatsApp dos motoboys da cidade dele (Conchal, Aguai, Eng. Coelho ou Araras): nome,
// WhatsApp dele, moto, localizacao no mapa e o servico em andamento (nunca o telefone do cliente).
// Sem grupo da cidade (ou se o envio falhar), avisa o WhatsApp do dono.
const driverSosSent = new Map();
const SOS_INTERVALO_MS = 60 * 1000;
const SOS_OK_ATE_MS = 6 * 60 * 60 * 1000;
function sosPhoneLabel(value) {
  const d = onlyDigits(value);
  if (d.length === 11) return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
  if (d.length === 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return d;
}
function sosCity(point, driver = {}) {
  const pelaPosicao = point ? (coordinateDistanceKm(point, ESTIVA_GERBI_CENTER) <= 8 ? 'conchal' : servedCityWithin(point, DRIVER_CITY_KM)) : '';
  if (pelaPosicao) return pelaPosicao;
  if (DRIVER_GROUP_CITIES.includes(driver.cidadeGps)) return driver.cidadeGps;
  return DRIVER_GROUP_CITIES.find((city) => driver.cidadesAtivas?.[city] === true) || 'conchal';
}
function sosMessage({ acao, driver = {}, point, accuracy, job, sosEmMs, now = Date.now() }) {
  const hora = (ms) => new Date(ms).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
  const nome = cleanText(driver.nome, 80) || 'Motoboy';
  if (acao === 'ok') return `✅ ${nome} avisou pelo app que está tudo bem (SOS das ${hora(sosEmMs || now)}).`;
  const moto = [cleanText(driver.motoModelo, 60), driver.motoPlaca ? `placa ${cleanText(driver.motoPlaca, 12)}` : ''].filter(Boolean).join(' · ');
  const linhas = [
    '🆘 *SOS — MOTOBOY PRECISA DE AJUDA*',
    `👤 ${nome}${driver.telefone ? ` · WhatsApp ${sosPhoneLabel(driver.telefone)}` : ''}`,
    moto ? `🏍️ ${moto}` : '',
    point
      ? `📍 Onde ele está: https://maps.google.com/?q=${point.lat.toFixed(6)},${point.lon.toFixed(6)}${accuracy ? ` (precisão ~${Math.round(accuracy)} m)` : ''}`
      : '📍 Sem GPS no celular dele agora: ligue para ele.',
    job ? `🧭 ${job}` : '',
    `🕒 ${hora(now)}`,
    '',
    'Quem estiver perto, ligue para ele e vá até lá. Perigo: 190 (Polícia) · 192 (SAMU).'
  ];
  return linhas.filter((linha, index) => linha || index === linhas.length - 2).join('\n');
}
async function driverActiveJobText(cpf) {
  const mine = (job) => onlyDigits(job.motoboyCpf) === cpf && ['aceita', 'retirada'].includes(job.status);
  const [rides, deliveries] = await Promise.all([
    activeJobsSnapshot('corridas', mine, () => db.collection('corridas').where('motoboyCpf', '==', cpf).where('status', 'in', ['aceita', 'retirada']).limit(1).get()),
    activeJobsSnapshot('entregas', mine, () => db.collection('entregas').where('motoboyCpf', '==', cpf).where('status', 'in', ['aceita', 'retirada']).limit(1).get())
  ]);
  const ride = rides.docs[0]?.data();
  if (ride) return `Em ${isStandaloneDelivery(ride) ? 'entrega avulsa' : 'corrida'}: ${cleanText(ride.origem, 80)} → ${cleanText(ride.destino, 80)}`;
  const delivery = deliveries.docs[0]?.data();
  if (delivery) return `Em entrega: ${cleanText(delivery.empresa, 60)} (${cleanText(delivery.retirada, 70)}) → ${cleanText(delivery.entrega, 70)}`;
  return '';
}
app.post('/api/drivers/:cpf/sos', async (req, res, next) => {
  try {
    const cpf = onlyDigits(req.params.cpf);
    if (cpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    const driver = await getDriverWithProof(cpf, req.body);
    const acao = req.body.acao === 'ok' ? 'ok' : 'sos';
    const anterior = driverSosSent.get(cpf);
    if (acao === 'sos' && anterior && Date.now() - anterior.emMs < SOS_INTERVALO_MS) {
      return res.status(429).json({ error: 'sos_recente', message: 'Seu pedido de ajuda já foi enviado agora há pouco. Se estiver em perigo, ligue 190.' });
    }
    if (acao === 'ok' && (!anterior || Date.now() - anterior.emMs > SOS_OK_ATE_MS)) {
      return res.status(409).json({ error: 'sem_sos', message: 'Não há pedido de ajuda aberto.' });
    }
    const lat = Number(req.body.lat), lon = Number(req.body.lon);
    const point = Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && (lat || lon) ? { lat, lon } : null;
    const accuracy = Math.min(5000, Math.max(0, Number(req.body.accuracy) || 0));
    const city = acao === 'ok' ? anterior.city : sosCity(point, driver);
    const job = acao === 'sos' ? await driverActiveJobText(cpf).catch(() => '') : '';
    const text = sosMessage({ acao, driver, point, accuracy, job, sosEmMs: anterior?.emMs });
    const settings = await supportAutomation.config().catch(() => ({}));
    const group = await whatsappGroupFor(city, settings).catch(() => '');
    let enviado = false;
    let destino = '';
    if (group) {
      enviado = (await sendEvolutionText(group, text).catch(() => ({ sent: false }))).sent === true;
      if (enviado) destino = 'grupo';
    }
    if (!enviado && OWNER_WHATSAPP) {
      enviado = (await sendEvolutionText(OWNER_WHATSAPP, text).catch(() => ({ sent: false }))).sent === true;
      if (enviado) destino = 'dono';
    }
    if (acao === 'sos') driverSosSent.set(cpf, { emMs: Date.now(), city });
    else driverSosSent.delete(cpf);
    if (driverSosSent.size > 1000) driverSosSent.delete(driverSosSent.keys().next().value);
    // Fica registrado para o dono (1 gravacao por pedido).
    await db.collection('sosMotoboys').add({
      motoboyCpf: cpf, motoboy: cleanText(driver.nome, 80), acao, cidade: city, enviado, destino,
      ...(point ? { lat, lon, precisao: accuracy } : {}), servico: job || '', criadoEmMs: Date.now()
    }).catch(() => {});
    if (!enviado) {
      return res.status(502).json({ error: 'sos_nao_enviado', cidade: city, message: 'Não consegui avisar o grupo agora. Ligue 190 (Polícia) ou 192 (SAMU).' });
    }
    return res.json({ ok: true, cidade: city, cidadeLabel: rideCityLabel(city), destino,
      message: acao === 'ok' ? 'Avisamos que está tudo bem.' : destino === 'grupo'
        ? `Pedido de ajuda enviado no grupo de ${rideCityLabel(city)}.` : 'Pedido de ajuda enviado para a central da MotoJá.' });
  } catch (error) {
    return next(error);
  }
});

// ---------- Perfil do motoboy: trocar a foto e os dados da moto ----------
// Sem passar pelo cadastro de novo. Nome, CPF, CNH e WhatsApp nao mudam por aqui (fale com o
// suporte). Placa ou documento da moto novos ficam marcados para o dono conferir, sem parar o motoboy.
app.post('/api/drivers/:cpf/perfil', authLimiter, async (req, res, next) => {
  try {
    const cpf = onlyDigits(req.params.cpf);
    if (cpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    const driverRef = db.collection('motoboys').doc(cpf);
    const snap = await driverRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'motoboy_nao_cadastrado', message: 'Motoboy não cadastrado.' });
    const driver = snap.data() || {};
    assertDriverProof(driver, req.body, { requireSession: true });
    if (driver.status === 'bloqueado' && driver.aguardandoAprovacaoEm === undefined) return res.status(403).json(driverBlockedResponse(driver));
    const update = {};
    if (req.body.fotoMotoboy !== undefined) {
      const foto = validDriverPhoto(req.body.fotoMotoboy);
      if (!foto) return res.status(400).json({ error: 'foto_invalida', message: 'Foto inválida. Tire outra foto do rosto, com boa luz.' });
      update.fotoMotoboy = foto;
      update.fotoAtualizadaEm = admin.firestore.FieldValue.serverTimestamp();
    }
    if (req.body.moto && typeof req.body.moto === 'object') {
      const modelo = cleanText(req.body.moto.modelo, 60);
      const ano = onlyDigits(req.body.moto.ano);
      const placa = cleanText(req.body.moto.placa, 12).toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!modelo || !/^(19|20)\d{2}$/.test(ano) || placa.length < 7) {
        return res.status(400).json({ error: 'dados_moto_invalidos', message: 'Preencha modelo, ano (4 números) e placa da moto.' });
      }
      update.motoModelo = modelo;
      update.motoAno = ano;
      update.motoPlaca = placa;
      if (placa !== String(driver.motoPlaca || '')) {
        update.motoAlteracaoPendente = true;
        update.motoAnterior = { modelo: driver.motoModelo || '', ano: driver.motoAno || '', placa: driver.motoPlaca || '' };
        update.motoAlteradaEm = admin.firestore.FieldValue.serverTimestamp();
      }
    }
    if (req.body.crlvFoto !== undefined) {
      const crlv = validDriverDocument(req.body.crlvFoto);
      if (!crlv) return res.status(400).json({ error: 'crlv_invalido', message: 'Foto do documento inválida. Tire outra foto, mais perto e com boa luz.' });
      update.crlvFoto = crlv;
      update.crlvAtualizadoEm = admin.firestore.FieldValue.serverTimestamp();
      update.motoAlteracaoPendente = true;
      update.motoAlteradaEm = admin.firestore.FieldValue.serverTimestamp();
    }
    if (!Object.keys(update).length) return res.status(400).json({ error: 'nada_para_salvar', message: 'Nada para salvar.' });
    update.atualizadoEm = admin.firestore.FieldValue.serverTimestamp();
    await driverRef.set(update, { merge: true });
    clearDriverProofCache(cpf);
    adminStateCache = null;
    markAdminRefetch('motoboys', cpf);
    const salvo = { ...driver, ...update };
    return res.json({
      ok: true,
      fotoMotoboy: salvo.fotoMotoboy || '',
      motoModelo: salvo.motoModelo || '', motoAno: salvo.motoAno || '', motoPlaca: salvo.motoPlaca || '',
      crlvCadastrado: !!salvo.crlvFoto,
      conferencia: update.motoAlteracaoPendente === true,
      message: update.motoAlteracaoPendente ? 'Salvo! O dono vai conferir a moto nova; você continua rodando.' : 'Salvo!'
    });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/drivers/:cpf/earnings/summary', async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.params.cpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    const driverDados = await getDriverWithProof(driverCpf, req.body);
    await initializeDriverEarnings(driverCpf);
    await Promise.race([
      sincronizarGanhosFood(driverCpf, driverDados).catch((error) => console.error('food ganho failed', error?.message)),
      new Promise((ok) => setTimeout(ok, 4000))
    ]);
    // Saldo com o app so na tela de Ganhos (a tela inicial confere o resumo a cada 2 min).
    const saldoApp = req.body.saldo === true ? await driverDebtSummary(driverCpf).catch(() => null) : undefined;

    const period = ['today', '7days', '30days', 'all'].includes(req.body.period) ? req.body.period : 'today';
    if (period === 'all') {
      const totalSnap = await driverEarningsRef(driverCpf).get();
      return res.json({ ok: true, period, summary: publicDriverEarnings(totalSnap.data()), days: [], saldoApp });
    }

    // Hoje tambem le ontem (1 documento a mais), para o app comparar.
    const count = period === '30days' ? 30 : period === '7days' ? 7 : 2;
    const dayKeys = Array.from({ length: count }, (_, index) => dateKeySaoPaulo(new Date(Date.now() - index * 86400000))).reverse();
    const chaveResumo = `${driverCpf}:${period}:${dayKeys[dayKeys.length - 1]}`;
    const resumoGuardado = driverSummaryCache.get(chaveResumo);
    const snapshots = resumoGuardado && Date.now() - resumoGuardado.at < DRIVER_SUMMARY_CACHE_MS
      ? resumoGuardado.snapshots
      : await db.getAll(...dayKeys.map((day) => driverEarningsDayRef(driverCpf, day)));
    if (!resumoGuardado || resumoGuardado.snapshots !== snapshots) {
      driverSummaryCache.set(chaveResumo, { at: Date.now(), snapshots });
      if (driverSummaryCache.size > 5000) driverSummaryCache.delete(driverSummaryCache.keys().next().value);
    }
    const total = emptyDriverEarnings();
    let days = snapshots.map((snapshot, index) => {
      const raw = snapshot.exists ? snapshot.data() || {} : emptyDriverEarnings();
      return { dia: dayKeys[index], raw, ...publicDriverEarnings(raw) };
    });
    let ontem = null;
    if (period === 'today') {
      ontem = days.length > 1 ? (({ raw, ...dia }) => dia)(days[0]) : null;
      days = days.slice(-1);
    }
    days.forEach((dia) => mergeDriverEarningsSummary(total, dia.raw));
    days = days.map(({ raw, ...dia }) => dia);
    return res.json({ ok: true, period, summary: publicDriverEarnings(total), days, ontem, saldoApp });
  } catch (error) {
    return next(error);
  }
});

// Saldo com o app: taxa de corridas em dinheiro ainda nao descontada (devendo) ou credito.
async function driverDebtSummary(driverCpf) {
  const cpf = onlyDigits(driverCpf);
  // Economia do banco: guardado ate mudar o cadastro, a divida ou um repasse do motoboy (noteDocWrite).
  const saved = driverDebtCache.get(cpf);
  if (saved && Date.now() - saved.at < 30 * 60 * 1000 && savedAfterLastWrite(driverWrittenAt, cpf, saved.at)) return saved.value;
  const startedAt = Date.now();
  const value = await loadDriverDebtSummary(cpf);
  // Gravou no cadastro dele enquanto lia: nao guarda (evita mostrar saldo velho).
  if (savedAfterLastWrite(driverWrittenAt, cpf, startedAt)) driverDebtCache.set(cpf, { at: startedAt, value });
  if (driverDebtCache.size > 2000) driverDebtCache.delete(driverDebtCache.keys().next().value);
  return value;
}
async function loadDriverDebtSummary(cpf) {
  const [driverSnap, history] = await Promise.all([
    db.collection('motoboys').doc(cpf).get(),
    db.collection('motoboys').doc(cpf).collection('dividaApp').orderBy('criadoEmMs', 'desc').limit(15).get()
  ]);
  const centavos = Math.round(Number(driverSnap.data()?.dividaAppCentavos || 0));
  // Devendo e com corrida paga na conta da MotoJa (sem Mercado Pago dele): a divida sai do repasse.
  let repasseAPagar = 0;
  {
    // Sempre (a tela de Ganhos mostra "MotoJa te repassa"); a resposta fica guardada (driverDebtCache).
    const repasses = await db.collection('repassesMotoboy').where('motoboyCpf', '==', cpf).where('status', '==', 'a_pagar').limit(30).get().catch(() => null);
    repasseAPagar = money((repasses?.docs || []).reduce((sum, doc) => sum + Number(doc.data()?.valor || 0), 0));
  }
  return {
    devendo: money(Math.max(0, centavos) / 100),
    credito: money(Math.max(0, -centavos) / 100),
    repasseAPagar,
    mercadoPagoConectado: !!driverSnap.data()?.mercadoPago?.accessToken,
    historico: history.docs.map((doc) => {
      const item = doc.data() || {};
      return { tipo: item.tipo, valor: money(Number(item.centavos || 0) / 100), descricao: item.descricao || '', emMs: Number(item.criadoEmMs || 0) };
    })
  };
}

app.post('/api/drivers/:cpf/earnings/history', async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.params.cpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    await getDriverWithProof(driverCpf, req.body);
    await initializeDriverEarnings(driverCpf);

    const historyRef = driverEarningsRef(driverCpf).collection('historico');
    // Extrato do periodo (hoje, 7 ou 30 dias): todos os servicos de uma vez, guardado ate um
    // ganho novo (forgetDriverSummary). Sem desde: a lista paginada de antes ("Geral").
    const desdeDias = [1, 7, 30].includes(Number(req.body.dias)) ? Number(req.body.dias) : 0;
    if (desdeDias) {
      const desdeDia = dateKeySaoPaulo(new Date(Date.now() - (desdeDias - 1) * 86400000));
      const desdeMs = new Date(`${desdeDia}T00:00:00-03:00`).getTime();
      const chave = `${driverCpf}:extrato:${desdeDia}`;
      const guardado = driverSummaryCache.get(chave);
      let docs = guardado && Date.now() - guardado.at < DRIVER_SUMMARY_CACHE_MS ? guardado.docs : null;
      if (!docs) {
        docs = (await historyRef.where('finalizadaEmMs', '>=', desdeMs).orderBy('finalizadaEmMs', 'desc').limit(400).get()).docs;
        driverSummaryCache.set(chave, { at: Date.now(), docs });
      }
      return res.json({ ok: true, items: docs.map((docSnap) => earningHistoryItem(docSnap)), nextCursor: '', desdeMs });
    }
    let query = historyRef.orderBy('finalizadaEmMs', 'desc');
    const cursor = cleanText(req.body.cursor, 140);
    if (cursor) {
      const cursorSnap = await historyRef.doc(cursor).get();
      if (cursorSnap.exists) query = query.startAfter(cursorSnap);
    }
    const snapshot = await query.limit(21).get();
    const hasMore = snapshot.docs.length > 20;
    const visible = snapshot.docs.slice(0, 20);
    const items = visible.map((docSnap) => earningHistoryItem(docSnap));
    return res.json({ ok: true, items, nextCursor: hasMore && visible.length ? visible[visible.length - 1].id : '' });
  } catch (error) {
    return next(error);
  }
});

function earningHistoryItem(docSnap) {
  const data = docSnap.data() || {};
  const ganhoCentavos = Number(data.ganhoCentavos || 0);
  const cobradoCentavos = Number(data.valorCobradoCentavos || 0);
  return {
    id: docSnap.id,
    tipo: data.tipo === 'entrega' ? 'entrega' : 'corrida',
    quantidadeEntregas: data.tipo === 'entrega' ? Math.max(0, Number(data.quantidadeEntregas ?? 1)) : 0,
    entregaNaNota: data.entregaNaNota === true,
    titulo: cleanText(data.titulo, 100),
    origem: cleanText(data.origem, 180),
    destino: cleanText(data.destino, 180),
    ganho: money(ganhoCentavos / 100),
    quilometros: Math.round(Number(data.quilometrosMetros || 0) / 10) / 100,
    finalizadaEmMs: Number(data.finalizadaEmMs || 0),
    forma: ['dinheiro', 'pix', 'cartao', 'app', 'empresa'].includes(data.forma) ? data.forma : '',
    recebedor: ['motoja', 'mercadopago'].includes(data.recebedor) ? data.recebedor : '',
    // Corrida: o que o cliente pagou e a taxa do app (no dinheiro, ela vira saldo devedor).
    valorCobrado: cobradoCentavos ? money(cobradoCentavos / 100) : 0,
    taxaApp: cobradoCentavos > ganhoCentavos ? money((cobradoCentavos - ganhoCentavos) / 100) : 0
  };
}

// Consulta pequena para encerrar o alarme local por estado confirmado no servidor.
// Pedidos do Food ainda livres para este motoboy (para o alerta contínuo). Guarda 3 s por motoboy,
// porque o app confere a cada 3 s.
const foodAbertasCache = new Map();
async function foodAbertasPara(cpf, driver) {
  const cached = foodAbertasCache.get(cpf);
  if (cached && Date.now() - cached.at < 3000) return cached.ids;
  let ids = new Map();
  if (foodConfigurado() && driver.status === 'ativo') {
    try {
      const r = await chamarFood('deliveries', motoboyParaFood(cpf, driver, { cidade: canonicalRideCity(driver.cidadeGps, 'conchal'), recebeEntregas: driverServices(driver).entrega }));
      ids = new Map((r.deliveries || []).filter((d) => !d.mine && d.status === 'pronto').map((d) => [d.id, Number(d.callUntil) > Date.now() ? Number(d.callUntil) : Date.now() + FOOD_OFFER_MS]));
    } catch (error) {
      console.warn('food call alerts failed', error?.message);
    }
  }
  foodAbertasCache.set(cpf, { at: Date.now(), ids });
  if (foodAbertasCache.size > 2000) foodAbertasCache.delete(foodAbertasCache.keys().next().value);
  return ids;
}

app.post('/api/drivers/:cpf/call-alerts', async (req, res, next) => {
  try {
    const cpf = onlyDigits(req.params.cpf);
    if (cpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    const driver = await getDriverWithProof(cpf, req.body);
    if (driverAvailability.state(cpf).desired && !driverAvailability.isReady(cpf))
      driverAvailability.initializeJobs(cpf, await loadDriverActiveJobs(cpf));
    const available = driverAvailability.state(cpf).available;
    if (!available) return res.json({ ok: true, available: false, offers: [] });
    let offers;
    const temFood = Array.isArray(req.body.offers) && req.body.offers.some((o) => pedidoDaOferta(o?.id));
    const foodAbertas = temFood ? await foodAbertasPara(cpf, driver) : new Map();
    try {
      offers = await reconcileCallOffers(req.body.offers, {
        expiry: driverCallExpiry,
        load: async (kind, id) => {
          const pedidoFood = kind === 'deliveries' ? pedidoDaOferta(id) : null;
          if (pedidoFood) return foodAbertas.has(pedidoFood) ? { status: 'pendente', expiraEmMs: foodAbertas.get(pedidoFood), food: true } : null;
          return offerDoc(kind === 'deliveries' ? 'entregas' : 'corridas', id);
        },
        allowed: (kind, job) => job.food === true || !job.motoboyExclusivoCpf && job.tipo !== 'servico_exclusivo' &&
          (kind === 'rides' ? driverWantsRide(driver, job) : !deliveryReservedForOther(job, cpf) && driverWantsDeliveryIn(driver, deliveryOperatingCity(job)))
      });
    } catch (error) {
      if (error.message === 'chamadas_invalidas') return res.status(400).json({ error: error.message });
      throw error;
    }
    res.set('cache-control', 'no-store');
    return res.json({ ok: true, available: true, offers });
  } catch (error) { next(error); }
});

// Economia do banco: a lista de chamadas abertas (e cada oferta conferida pelo alerta) e a
// mesma para todos os motoboys; guarda por poucos segundos e zera a cada mudanca de corrida.
const OPEN_JOBS_CACHE_MS = 5000;
const openJobsCache = new Map();
const offerDocCache = new Map();
function invalidateOpenJobs() { openJobsCache.clear(); offerDocCache.clear(); }
async function openJobsSnapshot(collectionName) {
  // Espelho ao vivo pronto: a lista aberta sai da memoria (zero leitura por motoboy).
  if (liveJobs.ready(collectionName)) return liveJobs.docs(collectionName, (job) => job.status === 'pendente').slice(0, 30);
  const cached = openJobsCache.get(collectionName);
  if (cached && Date.now() - cached.at < OPEN_JOBS_CACHE_MS) return cached.docs;
  const snapshot = await db.collection(collectionName).where('status', '==', 'pendente').limit(30).get();
  openJobsCache.set(collectionName, { at: Date.now(), docs: snapshot.docs });
  return snapshot.docs;
}
async function offerDoc(collectionName, id) {
  // Fora do espelho = nao esta mais em andamento (aceita por outro ja aparece com status).
  if (liveJobs.ready(collectionName)) return liveJobs.doc(collectionName, id)?.data() || null;
  const key = `${collectionName}/${id}`;
  const cached = offerDocCache.get(key);
  if (cached && Date.now() - cached.at < 2500) return cached.data;
  const snapshot = await db.collection(collectionName).doc(id).get();
  const data = snapshot.exists ? snapshot.data() : null;
  offerDocCache.set(key, { at: Date.now(), data });
  if (offerDocCache.size > 500) offerDocCache.delete(offerDocCache.keys().next().value);
  return data;
}

app.post('/api/drivers/:cpf/jobs', async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.params.cpf);
    const kind = req.body.kind === 'deliveries' ? 'deliveries' : 'rides';
    const scope = req.body.scope === 'mine' ? 'mine' : 'pending';
    const collectionName = kind === 'deliveries' ? 'entregas' : 'corridas';
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    const driver = await getDriverWithProof(driverCpf, req.body);

    const enabledCities = driverRideCities(driver);
    let docs = [];
    if (scope === 'mine') {
      const activeStatuses = kind === 'deliveries' ? ['aceita', 'retirada'] : ['aceita'];
      const snapshots = await Promise.all(activeStatuses.map((status) => activeJobsSnapshot(collectionName,
        (job) => onlyDigits(job.motoboyCpf) === driverCpf && job.status === status,
        () => db.collection(collectionName)
          .where('motoboyCpf', '==', driverCpf)
          .where('status', '==', status)
          .limit(15)
          .get())));
      docs = snapshots.flatMap((snapshot) => snapshot.docs);
    } else {
      const openDocs = await openJobsSnapshot(collectionName);
      const services = driverServices(driver);
      docs = kind === 'rides'
        ? openDocs.filter((docSnap) => enabledCities[rideOperatingCity(docSnap.data())] && services[rideServiceKind(docSnap.data())])
        : openDocs.filter((docSnap) => {
          const delivery = docSnap.data();
          if (deliveryReservedForOther(delivery, driverCpf)) return false;
          // A entrega do plano reservada para ele aparece em qualquer cidade (e mesmo com Entregas desligado).
          return onlyDigits(delivery.motoboyExclusivoCpf) === driverCpf || (services.entrega && enabledCities[deliveryOperatingCity(delivery)]);
        });
    }
    const jobs = sortJobs(docs.map((docSnap) => {
      const item = serializeFirestore({ id: docSnap.id, ...docSnap.data() });
      return scope === 'pending' ? publicPendingJob(item) : privateDriverJob(item);
    })).slice(0, 30);
    return res.json({ ok: true, jobs });
  } catch (error) {
    return next(error);
  }
});

// Planos em que o dono reservou este motoboy, para a contagem no app do motoboy.
app.post('/api/drivers/:cpf/plans', async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.params.cpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    await getDriverWithProof(driverCpf, req.body);
    const now = Date.now();
    const guardado = driverPlansCache.get(driverCpf);
    const snapshot = guardado && now - guardado.at < DRIVER_SUMMARY_CACHE_MS
      ? guardado.snapshot
      : await db.collection('planosAtivados').where('motoboyExclusivoCpf', '==', driverCpf).limit(20).get();
    if (!guardado || guardado.snapshot !== snapshot) {
      driverPlansCache.set(driverCpf, { at: now, snapshot });
      if (driverPlansCache.size > 3000) driverPlansCache.delete(driverPlansCache.keys().next().value);
    }
    const plans = snapshot.docs
      .map((doc) => doc.data() || {})
      .filter((plan) => Number(plan.expiraEmMs || 0) > now)
      .map((plan) => ({ empresa: plan.empresa || 'Empresa', tipo: plan.tipo === 'meio_periodo' ? 'meio_periodo' : 'diario', ativadoEmMs: Number(plan.ativadoEmMs || 0), expiraEmMs: Number(plan.expiraEmMs || 0) }))
      .sort((a, b) => a.expiraEmMs - b.expiraEmMs);
    return res.json({ ok: true, plans, now });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/drivers/:cpf/telegram-link', async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.params.cpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    await getDriverWithProof(driverCpf, req.body);
    const link = String(process.env.TELEGRAM_GROUP_LINK || 'https://t.me/+M49aycYVf_kyZjUx').trim();
    if (!/^https:\/\/t\.me\//i.test(link)) {
      return res.status(404).json({
        error: 'telegram_nao_configurado',
        message: 'Grupo do Telegram ainda nao configurado no servidor.'
      });
    }
    return res.json({ ok: true, link });
  } catch (error) {
    return next(error);
  }
});

// Vincula o Telegram privado do motoboy: devolve o link t.me/<robo>?start=<codigo>.
app.post('/api/drivers/:cpf/telegram-dm-link', authLimiter, async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.params.cpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    await getDriverWithProof(driverCpf, req.body);
    if (!process.env.TELEGRAM_BOT_TOKEN) return res.status(503).json({ error: 'telegram_nao_configurado', message: 'O robô do Telegram ainda não foi configurado no servidor.' });
    const result = await driverTelegram.createLink(driverCpf);
    return res.json({ ok: true, ...result });
  } catch (error) {
    if (error.message?.startsWith('telegram_') || error.status === 502) return res.status(503).json({ error: 'telegram_indisponivel', message: 'Não consegui falar com o Telegram agora. Tente de novo em instantes.' });
    return next(error);
  }
});

// Situacao dos avisos do motoboy (Telegram vinculado e aparelhos com push).
app.post('/api/drivers/:cpf/notification-status', async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.params.cpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    // O app pergunta toda vez que volta para a tela: usa o cadastro guardado (cai quando muda).
    const driver = await getDriverWithProof(driverCpf, req.body) || {};
    const devices = Object.values(driver.fcmTokens || {}).filter((info) => info?.ativo !== false).length;
    return res.json({ ok: true, telegram: { configured: !!process.env.TELEGRAM_BOT_TOKEN, linked: !!driver.telegramChatId }, push: { devices } });
  } catch (error) {
    return next(error);
  }
});

// Teste de aviso: manda um push para os aparelhos do motoboy e uma mensagem no Telegram dele.
app.post('/api/drivers/:cpf/notification-test', authLimiter, async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.params.cpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    await getDriverWithProof(driverCpf, req.body);
    // Le de novo do banco: o cache da prova pode ser de antes de vincular o Telegram.
    const driver = (await db.collection('motoboys').doc(driverCpf).get()).data() || {};
    const tokens = Object.entries(driver.fcmTokens || {}).filter(([, info]) => info?.ativo !== false).map(([token]) => token);
    let push = { sent: 0, failed: 0, devices: tokens.length };
    if (tokens.length) {
      const response = await admin.messaging().sendEachForMulticast({
        tokens,
        notification: { title: 'Teste MotoJá', body: 'Se você viu isto com o celular bloqueado, os avisos estão chegando.' },
        webpush: { headers: { Urgency: 'high', TTL: '120' }, fcmOptions: { link: appUrl('/motoboy.html') } },
        android: androidCallConfig('teste_aviso'),
        apns: iosAlert('teste_aviso'),
        data: { tipo: 'teste_aviso' }
      }).catch(() => ({ successCount: 0, failureCount: tokens.length }));
      push = { sent: response.successCount, failed: response.failureCount, devices: tokens.length };
    }
    const telegram = driver.telegramChatId
      ? await driverTelegram.sendTo(driver.telegramChatId, '🔔 Teste MotoJá: se você ouviu este aviso, as chamadas vão chegar aqui no Telegram.')
      : { sent: false, reason: 'sem_telegram' };
    if (telegram.blocked) await db.collection('motoboys').doc(driverCpf).set({ telegramChatId: '' }, { merge: true });
    return res.json({ ok: true, push, telegram: { linked: !!driver.telegramChatId && !telegram.blocked, sent: telegram.sent === true } });
  } catch (error) {
    return next(error);
  }
});

// Mensagens recebidas pelo robo do Telegram (vinculo /start <codigo> e /parar).
app.post('/api/telegram/webhook', async (req, res) => {
  if (!process.env.TELEGRAM_BOT_TOKEN || req.get('x-telegram-bot-api-secret-token') !== telegramWebhookSecret()) return res.status(401).json({ error: 'nao_autorizado' });
  try {
    await driverTelegram.handleUpdate(req.body || {});
  } catch (error) {
    console.error('telegram webhook failed', error?.message);
  }
  return res.json({ ok: true });
});

app.get('/api/companies/:phone/balance', assertCompany, async (req, res, next) => {
  try {
    const companyRef = companyRefFromPhone(req.params.phone);
    if (!companyRef) return res.status(400).json({ error: 'telefone_empresa_invalido' });
    if (companyRef.id !== req.companyId) return res.status(403).json({ error: 'empresa_nao_autorizada' });

    const snap = await companyRef.get();
    const data = snap.exists ? snap.data() : {};
    res.json({ ok: true, telefoneEmpresa: companyRef.id, ...companyBalance(data) });
  } catch (error) {
    next(error);
  }
});

app.post('/api/companies/register', authLimiter, async (req, res, next) => {
  try {
    const empresa = String(req.body.empresa || '').slice(0, 120).trim();
    const responsavel = String(req.body.responsavel || '').slice(0, 120).trim();
    const email = String(req.body.email || '').trim().toLowerCase().slice(0, 160);
    const telefoneEmpresa = onlyDigits(req.body.telefoneEmpresa);
    const retirada = String(req.body.retirada || '').slice(0, 300).trim();
    const password = String(req.body.password || '');
    if (!empresa || !responsavel || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || telefoneEmpresa.length < 10 || telefoneEmpresa.length > 11 || password.length < 8) {
      return res.status(400).json({ error: 'dados_empresa_invalidos', message: 'Preencha empresa, responsavel, email, WhatsApp e senha com pelo menos 8 caracteres.' });
    }

    const companyRef = companyRefFromPhone(telefoneEmpresa);
    const existingByPhone = await companyRef.get();
    if (existingByPhone.exists && existingByPhone.data()?.passwordHash) {
      return res.status(409).json({ error: 'empresa_ja_cadastrada', message: 'Esta empresa ja tem conta. Use Entrar ou Esqueci minha senha.' });
    }

    const existingByEmail = await db.collection('empresas').where('email', '==', email).limit(1).get();
    if (!existingByEmail.empty && existingByEmail.docs[0].id !== telefoneEmpresa) {
      return res.status(409).json({ error: 'email_ja_cadastrado', message: 'Este email ja esta cadastrado em outra empresa.' });
    }

    const auth = passwordHash(password);
    const companyData = {
      empresa,
      responsavel,
      email,
      telefoneEmpresa,
      retirada,
      status: 'aguardando_aprovacao',
      passwordSalt: auth.salt,
      passwordHash: auth.hash,
      saldo: admin.firestore.FieldValue.increment(0),
      reservado: admin.firestore.FieldValue.increment(0),
      cadastradaEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp(),
      ultimoLoginEm: admin.firestore.FieldValue.serverTimestamp()
    };
    await companyRef.set(companyData, { merge: true });
    adminStateCache = null;

    res.status(201).json({
      ok: true,
      pendingApproval: true,
      message: 'Cadastro enviado. Aguarde a aprovação da MotoJÁ para acessar o painel.',
      company: publicCompany({ empresa, responsavel, email, telefoneEmpresa, retirada, status: 'aguardando_aprovacao' }, telefoneEmpresa)
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/companies/login', authLimiter, async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase().slice(0, 160);
    const password = String(req.body.password || '');
    const snap = await db.collection('empresas').where('email', '==', email).limit(1).get();
    if (snap.empty) {
      passwordHash(password || crypto.randomBytes(12).toString('hex'));
      return res.status(401).json({ error: 'credenciais_empresa_invalidas', message: 'Email ou senha incorretos.' });
    }
    const company = snap.docs[0].data() || {};
    if (!verifyPassword(password, company)) {
      return res.status(401).json({ error: 'credenciais_empresa_invalidas', message: 'Email ou senha incorretos.' });
    }
    const status = companyStatus(company);
    if (status !== 'aprovada') {
      return res.status(403).json({
        error: status === 'bloqueada' ? 'empresa_bloqueada' : 'empresa_aguardando_aprovacao',
        message: status === 'bloqueada'
          ? 'Esta empresa está bloqueada. Fale com o suporte MotoJÁ.'
          : 'Seu cadastro ainda está aguardando aprovação da MotoJÁ.'
      });
    }
    const token = await issueCompanySession(snap.docs[0].ref);
    res.json({ ok: true, token, company: publicCompany(company, snap.docs[0].id) });
  } catch (error) {
    next(error);
  }
});

app.post('/api/companies/logout', assertCompany, async (req, res, next) => {
  try {
    const update = {
      ultimoLogoutEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    };
    if (req.companySessionHash) {
      update[`companySessions.${req.companySessionHash}`] = admin.firestore.FieldValue.delete();
    } else {
      update.sessionTokenHash = admin.firestore.FieldValue.delete();
      update.sessionIssuedAtMs = admin.firestore.FieldValue.delete();
      update.sessionExpiresAtMs = admin.firestore.FieldValue.delete();
    }
    await req.companySnap.ref.update(update);
    companySessionCache.clear();
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/companies/password-recovery', authLimiter, async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase().slice(0, 160);
    const telefoneEmpresa = onlyDigits(req.body.telefoneEmpresa);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || telefoneEmpresa.length < 10 || telefoneEmpresa.length > 11) {
      return res.status(400).json({ error: 'dados_recuperacao_invalidos', message: 'Digite o email e o WhatsApp cadastrados da empresa.' });
    }
    const snap = await db.collection('empresas').where('email', '==', email).limit(1).get();
    if (snap.empty) {
      return res.status(202).json({ ok: true, message: 'Se os dados conferirem, o pedido sera enviado ao dono.' });
    }
    const doc = snap.docs[0];
    const company = doc.data() || {};
    if (onlyDigits(company.telefoneEmpresa || doc.id) !== telefoneEmpresa) {
      return res.status(202).json({ ok: true, message: 'Se os dados conferirem, o pedido sera enviado ao dono.' });
    }
    const recoveryRef = db.collection('recuperacoesSenhaEmpresa').doc();
    await recoveryRef.set({
      companyId: doc.id,
      empresa: cleanText(company.empresa || '', 120),
      responsavel: cleanText(company.responsavel || '', 120),
      email,
      telefoneEmpresa,
      status: 'pendente',
      criadaEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    });
    return res.status(202).json({ ok: true, message: 'Se os dados conferirem, o pedido sera enviado ao dono.' });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/customers/device-status', authLimiter, async (req, res, next) => {
  try {
    const deviceId = validDeviceId(req.body.deviceId);
    const telefoneCliente = onlyDigits(req.body.telefoneCliente).slice(0, 11);
    if (!deviceId) return res.status(400).json({ error: 'aparelho_invalido' });
    const header = String(req.header('authorization') || '');
    const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    const session = await findCustomerSession(token);
    const authenticated = !!(session && customerProfileComplete(session.customer));
    const completedRides = CUSTOMER_REGISTRATION_ENFORCED && !authenticated
      ? await completedCustomerRides(deviceId)
      : 0;
    return res.json({
      ok: true,
      authenticated,
      registrationRequired: CUSTOMER_REGISTRATION_ENFORCED && !authenticated && completedRides >= CUSTOMER_FREE_RIDES,
      completedRides,
      freeRideLimit: CUSTOMER_FREE_RIDES,
      customer: authenticated ? publicCustomer(session.customer, session.customerId) : null
    });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/customers/otp/request', customerOtpLimiter, async (req, res, next) => {
  try {
    const telefoneCliente = onlyDigits(req.body.telefoneCliente).slice(0, 11);
    const deviceId = validDeviceId(req.body.deviceId);
    if (telefoneCliente.length < 10 || telefoneCliente.length > 11 || !deviceId) {
      return res.status(400).json({ error: 'whatsapp_invalido', message: 'Digite um WhatsApp com DDD.' });
    }
    const code = String(crypto.randomInt(100000, 1000000));
    const otpRef = db.collection('customerOtp').doc(hashSecret(`${telefoneCliente}:${deviceId}`));
    const delivery = await sendEvolutionText(`55${telefoneCliente}`, `Nexus MotoJá: seu código de confirmação é ${code}. Ele vence em 10 minutos. Não compartilhe este código.`);
    if (!delivery.sent) {
      return res.status(503).json({ error: 'whatsapp_otp_indisponivel', message: 'A confirmacao por WhatsApp ainda nao esta disponivel. Fale com o suporte.' });
    }
    await otpRef.set({
      telefoneCliente,
      deviceHash: hashSecret(deviceId),
      codeHash: hashSecret(code),
      expiresAtMs: Date.now() + CUSTOMER_OTP_MS,
      attempts: 0,
      verified: false,
      criadaEm: admin.firestore.FieldValue.serverTimestamp()
    });
    return res.json({ ok: true, message: 'Codigo enviado pelo WhatsApp.' });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/customers/otp/verify', authLimiter, async (req, res, next) => {
  try {
    const telefoneCliente = onlyDigits(req.body.telefoneCliente).slice(0, 11);
    const deviceId = validDeviceId(req.body.deviceId);
    const code = onlyDigits(req.body.code).slice(0, 6);
    if (!deviceId || telefoneCliente.length < 10 || code.length !== 6) {
      return res.status(400).json({ error: 'codigo_invalido', message: 'Digite o codigo de 6 numeros.' });
    }
    const otpRef = db.collection('customerOtp').doc(hashSecret(`${telefoneCliente}:${deviceId}`));
    let verificationToken = '';
    let verificationError = null;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(otpRef);
      const data = snap.data() || {};
      if (!snap.exists || data.expiresAtMs < Date.now() || Number(data.attempts || 0) >= 5) {
        verificationError = { code: 'codigo_expirado', message: 'Código expirado. Solicite um novo.' };
        return;
      }
      if (!safeEqual(hashSecret(code), data.codeHash || '')) {
        tx.set(otpRef, { attempts: admin.firestore.FieldValue.increment(1) }, { merge: true });
        verificationError = { code: 'codigo_incorreto', message: 'Código incorreto. Confira e tente novamente.' };
        return;
      }
      verificationToken = crypto.randomBytes(32).toString('hex');
      tx.set(otpRef, {
        verified: true,
        verificationTokenHash: hashSecret(verificationToken),
        verificationExpiresAtMs: Date.now() + CUSTOMER_VERIFICATION_MS,
        verificadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
    });
    if (verificationError) {
      return res.status(400).json({ error: verificationError.code, message: verificationError.message });
    }
    return res.json({ ok: true, verificationToken });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/customers/register', authLimiter, async (req, res, next) => {
  try {
    const nome = cleanText(req.body.nome, 80);
    const telefoneCliente = onlyDigits(req.body.telefoneCliente).slice(0, 11);
    const cpf = onlyDigits(req.body.cpf);
    const birth = validBirthDate(req.body.dataNascimento);
    const origem = cleanText(req.body.origem, 300);
    const fotoCliente = validDriverPhoto(req.body.fotoCliente);
    const password = String(req.body.password || '');
    const deviceId = validDeviceId(req.body.deviceId);
    const verificationToken = String(req.body.verificationToken || '').trim();
    const indicacao = normalizeReferralCode(req.body.indicacao);
    if (!nome || telefoneCliente.length < 10 || !validCpf(cpf) || !birth || !fotoCliente || password.length < 6 || !deviceId) {
      return res.status(400).json({ error: 'dados_cliente_invalidos', message: 'Preencha nome, CPF valido, nascimento, foto e senha com pelo menos 6 caracteres.' });
    }
    const otpRef = db.collection('customerOtp').doc(hashSecret(`${telefoneCliente}:${deviceId}`));
    const cpfHash = hashSecret(cpf);
    const customerRef = db.collection('clientes').doc(telefoneCliente);
    const cpfRef = db.collection('customerCpf').doc(cpfHash);
    const auth = passwordHash(password);
    const customerData = {
      nome,
      telefoneCliente,
      origem,
      fotoCliente,
      cpfHash,
      cpfEncrypted: encryptSecret(cpf),
      cpfFinal: cpf.slice(-4),
      dataNascimento: birth.text,
      idadeCadastro: birth.age,
      clienteDeviceId: deviceId,
      whatsappVerificadoEm: admin.firestore.FieldValue.serverTimestamp(),
      passwordSalt: auth.salt,
      passwordHash: auth.hash,
      cadastradaEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    };
    let registrationError = null;
    await db.runTransaction(async (tx) => {
      const [freshOtpSnap, cpfSnap, customerSnap, referralSnap] = await Promise.all([
        tx.get(otpRef),
        tx.get(cpfRef),
        tx.get(customerRef),
        indicacao ? tx.get(db.collection('codigosIndicacao').doc(indicacao)) : Promise.resolve(null)
      ]);
      const freshOtp = freshOtpSnap.data() || {};
      if (!freshOtpSnap.exists || !freshOtp.verified || freshOtp.verificationExpiresAtMs < Date.now() || !safeEqual(hashSecret(verificationToken), freshOtp.verificationTokenHash || '')) {
        registrationError = { status: 401, code: 'whatsapp_nao_verificado', message: 'Confirme novamente o código enviado pelo WhatsApp.' };
        return;
      }
      const cpfOwnerId = String(cpfSnap.data()?.customerId || '');
      if (cpfSnap.exists && cpfOwnerId !== telefoneCliente) {
        registrationError = { status: 409, code: 'cpf_ja_cadastrado', message: 'Este CPF já possui cadastro. Use a tela de login.' };
        return;
      }
      // Indique e ganhe: so vale para cadastro novo e nunca para o proprio cliente.
      const referrerId = String(referralSnap?.data()?.customerId || '');
      const firstSignup = !customerSnap.data()?.cadastradaEm;
      if (referrerId && referrerId !== telefoneCliente && firstSignup && !customerSnap.data()?.indicadoPor) {
        customerData.indicadoPor = referrerId;
        customerData.indicadoEmMs = Date.now();
      }
      tx.set(customerRef, customerData, { merge: true });
      tx.set(cpfRef, {
        customerId: telefoneCliente,
        cpfFinal: cpf.slice(-4),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      tx.delete(otpRef);
    });
    if (registrationError) {
      return res.status(registrationError.status).json({ error: registrationError.code, message: registrationError.message });
    }
    const token = await issueCustomerSession(customerRef);
    return res.status(201).json({ ok: true, token, customer: publicCustomer(customerData, telefoneCliente) });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/customers/login', authLimiter, async (req, res, next) => {
  try {
    const cpf = onlyDigits(req.body.cpf);
    const password = String(req.body.password || '');
    const deviceId = validDeviceId(req.body.deviceId);
    if (!validCpf(cpf) || password.length < 6 || !deviceId) {
      return res.status(400).json({ error: 'dados_cliente_invalidos', message: 'Digite CPF e senha.' });
    }
    const snap = await db.collection('clientes').where('cpfHash', '==', hashSecret(cpf)).limit(1).get();
    if (snap.empty || !verifyPassword(password, snap.docs[0].data()) || !customerProfileComplete(snap.docs[0].data())) {
      passwordHash(password || crypto.randomBytes(12).toString('hex'));
      return res.status(401).json({ error: 'credenciais_cliente_invalidas', message: 'CPF ou senha incorretos.' });
    }
    await snap.docs[0].ref.set({ clienteDeviceId: deviceId, atualizadaEm: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    const token = await issueCustomerSession(snap.docs[0].ref);
    return res.json({ ok: true, token, customer: publicCustomer(snap.docs[0].data(), snap.docs[0].id) });
  } catch (error) {
    return next(error);
  }
});

// Esqueci minha senha: o codigo vai somente para o WhatsApp ja cadastrado na conta
// (nunca para um numero digitado agora). A senha antiga nao e exibida em lugar nenhum.
function customerPasswordResetRef(cpf, deviceId) {
  return db.collection('customerPasswordReset').doc(hashSecret(`${cpf}:${deviceId}`));
}

app.post('/api/customers/password-reset/request', customerOtpLimiter, async (req, res, next) => {
  try {
    const cpf = onlyDigits(req.body.cpf);
    const deviceId = validDeviceId(req.body.deviceId);
    if (!validCpf(cpf) || !deviceId) {
      return res.status(400).json({ error: 'cpf_invalido', message: 'Digite o CPF da sua conta.' });
    }
    const generic = { ok: true, message: 'Se o CPF tiver cadastro, enviamos um código para o WhatsApp da conta. Ele vence em 10 minutos.' };
    const snap = await db.collection('clientes').where('cpfHash', '==', hashSecret(cpf)).limit(1).get();
    const customer = snap.empty ? null : snap.docs[0].data() || {};
    const phone = customer ? onlyDigits(customer.telefoneCliente || snap.docs[0].id) : '';
    if (!customer || !customerProfileComplete(customer) || phone.length < 10 || phone.length > 11) {
      return res.json(generic);
    }
    const code = String(crypto.randomInt(100000, 1000000));
    const delivery = await sendEvolutionText(`55${phone}`, `Nexus MotoJá: seu código para criar uma nova senha é ${code}. Ele vence em 10 minutos. Se não foi você, ignore esta mensagem e não compartilhe o código.`);
    if (!delivery.sent) {
      return res.status(503).json({ error: 'whatsapp_otp_indisponivel', message: 'Não consegui enviar o código pelo WhatsApp agora. Tente de novo em alguns minutos ou fale com o suporte.' });
    }
    await customerPasswordResetRef(cpf, deviceId).set({
      customerId: snap.docs[0].id,
      codeHash: hashSecret(code),
      expiresAtMs: Date.now() + CUSTOMER_OTP_MS,
      attempts: 0,
      criadaEm: admin.firestore.FieldValue.serverTimestamp()
    });
    return res.json(generic);
  } catch (error) {
    return next(error);
  }
});

app.post('/api/customers/password-reset/confirm', authLimiter, async (req, res, next) => {
  try {
    const cpf = onlyDigits(req.body.cpf);
    const deviceId = validDeviceId(req.body.deviceId);
    const code = onlyDigits(req.body.code).slice(0, 6);
    const password = String(req.body.password || '');
    if (!validCpf(cpf) || !deviceId || code.length !== 6) {
      return res.status(400).json({ error: 'codigo_invalido', message: 'Digite o código de 6 números.' });
    }
    if (password.length < 6 || password.length > 128) {
      return res.status(400).json({ error: 'senha_invalida', message: 'A nova senha precisa ter pelo menos 6 caracteres.' });
    }
    const resetRef = customerPasswordResetRef(cpf, deviceId);
    const auth = passwordHash(password);
    let customerRef = null;
    let failure = null;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(resetRef);
      const data = snap.data() || {};
      if (!snap.exists || Number(data.expiresAtMs || 0) < Date.now() || Number(data.attempts || 0) >= 5) {
        failure = { code: 'codigo_expirado', message: 'Código expirado. Peça um novo código.' };
        return;
      }
      if (!safeEqual(hashSecret(code), data.codeHash || '')) {
        tx.set(resetRef, { attempts: admin.firestore.FieldValue.increment(1) }, { merge: true });
        failure = { code: 'codigo_incorreto', message: 'Código incorreto. Confira e tente novamente.' };
        return;
      }
      const ref = db.collection('clientes').doc(String(data.customerId || ''));
      const customerSnap = await tx.get(ref);
      const customer = customerSnap.data() || {};
      if (!customerSnap.exists || customer.cpfHash !== hashSecret(cpf)) {
        failure = { code: 'codigo_expirado', message: 'Código expirado. Peça um novo código.' };
        tx.delete(resetRef);
        return;
      }
      tx.set(ref, {
        passwordSalt: auth.salt,
        passwordHash: auth.hash,
        senhaRedefinidaEm: admin.firestore.FieldValue.serverTimestamp(),
        clienteDeviceId: deviceId,
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      tx.delete(resetRef);
      customerRef = ref;
    });
    if (failure) return res.status(400).json({ error: failure.code, message: failure.message });
    // Uma nova sessao substitui a anterior: outros aparelhos precisam entrar de novo.
    const token = await issueCustomerSession(customerRef, { revokeOthers: true });
    const fresh = await customerRef.get();
    return res.json({ ok: true, token, customer: publicCustomer(fresh.data() || {}, customerRef.id), message: 'Senha alterada com sucesso.' });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/customers/logout', async (req, res, next) => {
  try {
    const header = String(req.header('authorization') || '');
    const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    const session = await findCustomerSession(token);
    if (session) {
      // Sai so deste aparelho; os outros continuam conectados.
      const hash = hashSecret(token);
      await session.customerSnap.ref.set({
        ...(session.customer.sessionTokenHash === hash ? { sessionTokenHash: admin.firestore.FieldValue.delete() } : {}),
        sessionTokenHashes: admin.firestore.FieldValue.arrayRemove(hash),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
    }
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/customers/me', createRideLimiter, async (req, res, next) => {
  try {
    const header = String(req.header('authorization') || '');
    const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    if (!token) return res.status(401).json({ error: 'cliente_login_obrigatorio' });
    const session = await findCustomerSession(token);
    if (!session) return res.status(401).json({ error: 'sessao_cliente_invalida' });
    const update = {
      nome: cleanText(req.body.nome, 80),
      telefoneCliente: session.customerId,
      origem: cleanText(req.body.origem, 300),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    };
    const fotoCliente = validDriverPhoto(req.body.fotoCliente);
    if (fotoCliente) update.fotoCliente = fotoCliente;
    if (!update.nome) return res.status(400).json({ error: 'nome_cliente_obrigatorio', message: 'Digite seu nome para salvar o perfil.' });
    await session.customerSnap.ref.set(update, { merge: true });
    res.json({ ok: true, customer: publicCustomer({ ...session.customer, ...update, fotoCliente: fotoCliente || session.customer.fotoCliente }, session.customerId) });
  } catch (error) {
    next(error);
  }
});

app.post('/api/customers/push-token', createRideLimiter, async (req, res, next) => {
  try {
    const telefoneCliente = onlyDigits(req.body.telefoneCliente);
    const token = String(req.body.token || '').trim();
    const nome = cleanText(req.body.nome, 80);
    if (telefoneCliente.length < 10 || telefoneCliente.length > 11 || !token) {
      return res.status(400).json({ error: 'dados_invalidos', message: 'Informe WhatsApp e permita notificacoes.' });
    }

    await db.collection('clientes').doc(telefoneCliente).set({
      nome: nome || 'Cliente MotoJa',
      telefoneCliente,
      temLembrete: true,
      fcmTokens: {
        [token]: {
          ativo: true,
          tipo: 'cliente_lembrete',
          horarios: CUSTOMER_REMINDER_SLOTS.map((item) => item.time),
          userAgent: String(req.body.userAgent || '').slice(0, 300),
          atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
        }
      },
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    res.json({ ok: true, horarios: CUSTOMER_REMINDER_SLOTS.map((item) => item.time) });
  } catch (error) {
    next(error);
  }
});

app.get('/api/customers/me/rides', createRideLimiter, async (req, res, next) => {
  try {
    const header = String(req.header('authorization') || '');
    const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    if (!token) return res.status(401).json({ error: 'cliente_login_obrigatorio' });
    const session = await findCustomerSession(token);
    if (!session || !customerProfileComplete(session.customer)) return res.status(401).json({ error: 'sessao_cliente_invalida' });

    const telefoneCliente = session.customerId;
    const ridesSnap = await db.collection('corridas')
      .where('telefoneCliente', '==', telefoneCliente)
      .limit(80)
      .get();

    const rides = ridesSnap.docs
      .map((docSnap) => {
        const ride = serializeFirestore({ id: docSnap.id, ...docSnap.data() });
        return {
          id: ride.id,
          status: ride.status || '',
          origem: ride.origemDigitada || ride.origem || '',
          destino: ride.destino || '',
          destinoEncontrado: ride.destinoEncontrado || '',
          km: Number(ride.km || 0),
          valor: Number(ride.valor || 0),
          precoLabel: ride.precoLabel || '',
          motoboy: ride.motoboy || '',
          motoboyFoto: validDriverPhoto(ride.motoboyFoto) || '',
          modalidade: ride.modalidade || 'corrida',
          origemLat: Number(ride.origemLat || 0),
          origemLon: Number(ride.origemLon || 0),
          destinoLat: Number(ride.destinoLat || 0),
          destinoLon: Number(ride.destinoLon || 0),
          avaliacaoNota: Number(ride.avaliacao?.nota || 0),
          podeAvaliar: !ratingBlocker(ride, timestampMs(ride.finalizadaEm)),
          criadaEm: ride.criadaEm || null,
          aceitaEm: ride.aceitaEm || null,
          finalizadaEm: ride.finalizadaEm || null
        };
      })
      .sort((a, b) => timestampMs(b.criadaEm) - timestampMs(a.criadaEm));

    return res.json({ ok: true, rides });
  } catch (error) {
    return next(error);
  }
});

// ---------- Menu do cliente: Motoristas e Indique e ganhe ----------
// Lista "Nossos motoboys": so para cliente com cadastro e so quem esta Disponivel
// agora. A foto sai por um link que vale 10 minutos (sem expor CPF ou telefone).
const PUBLIC_PHOTO_SECRET = crypto.randomBytes(24).toString('hex');
const PUBLIC_PHOTO_TTL_MS = 10 * 60 * 1000;
let publicDriversCache = null;
async function publicDriversList() {
  if (publicDriversCache && publicDriversCache.expiresAt > Date.now()) return publicDriversCache;
  const snapshot = await activeDriverDocs();
  const drivers = snapshot.docs.slice(0, 300).map((doc) => {
    const data = doc.data() || {};
    return { cpf: doc.id, data: { ...data, fotoMotoboy: validDriverPhoto(data.fotoMotoboy) } };
  });
  // Nome, foto e nota mudam pouco; quem esta online vem da memoria (driverAvailability).
  // Antes relia todos os motoboys ativos a cada 1 min; agora a cada 30 min.
  publicDriversCache = { drivers, byId: new Map(drivers.map((d) => [publicDriverId(d.cpf), d])), expiresAt: Date.now() + 30 * 60 * 1000 };
  return publicDriversCache;
}

function publicPhotoSignature(id, expiresAtMs) {
  return hashSecret(`${id}:${expiresAtMs}:${PUBLIC_PHOTO_SECRET}`).slice(0, 32);
}

async function requireCustomerSession(req) {
  const header = String(req.header('authorization') || '');
  const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
  const session = token ? await findCustomerSession(token) : null;
  return session && customerProfileComplete(session.customer) ? session : null;
}

app.get('/api/drivers/public', mapLimiter, async (req, res, next) => {
  try {
    if (!await requireCustomerSession(req)) return res.status(401).json({ error: 'cliente_login_obrigatorio', message: 'Entre na sua conta para ver os motoboys.' });
    const list = await publicDriversList();
    const expiresAtMs = Date.now() + PUBLIC_PHOTO_TTL_MS;
    const motoboys = sortPublicDrivers(list.drivers
      .map((d) => publicDriverCard(d.cpf, d.data, driverAvailability.state(d.cpf)))
      .filter((card) => card.online))
      .map((card) => ({ ...card, foto: card.temFoto ? `/api/drivers/public/${card.id}/photo?e=${expiresAtMs}&s=${publicPhotoSignature(card.id, expiresAtMs)}` : '' }));
    res.set('cache-control', 'no-store');
    return res.json({ ok: true, motoboys });
  } catch (error) {
    return next(error);
  }
});

app.get('/api/drivers/public/:id/photo', mapLimiter, async (req, res, next) => {
  try {
    const id = String(req.params.id || '');
    const expiresAtMs = Number(req.query.e || 0);
    if (!expiresAtMs || expiresAtMs < Date.now() || expiresAtMs > Date.now() + PUBLIC_PHOTO_TTL_MS || !safeEqual(String(req.query.s || ''), publicPhotoSignature(id, expiresAtMs))) return res.status(403).end();
    const driver = (await publicDriversList()).byId.get(id);
    const [, type, data] = String(driver?.data?.fotoMotoboy || '').match(/^data:(image\/[a-z]+);base64,(.+)$/) || [];
    if (!data) return res.status(404).end();
    res.set('cache-control', 'private, max-age=600');
    res.set('cross-origin-resource-policy', 'cross-origin');
    return res.type(type).send(Buffer.from(data, 'base64'));
  } catch (error) {
    return next(error);
  }
});

// Codigo de indicacao do cliente (criado na primeira vez, sem repetir entre clientes).
async function customerReferralCode(customerRef, customer = {}) {
  if (customer.codigoIndicacao) return customer.codigoIndicacao;
  for (let attempt = 0; attempt < 6; attempt++) {
    const code = referralCode(customerRef.id, attempt);
    const codeRef = db.collection('codigosIndicacao').doc(code);
    const claimed = await db.runTransaction(async (tx) => {
      const snap = await tx.get(codeRef);
      if (snap.exists && snap.data()?.customerId !== customerRef.id) return false;
      tx.set(codeRef, { customerId: customerRef.id, criadoEmMs: Date.now() });
      tx.set(customerRef, { codigoIndicacao: code }, { merge: true });
      return true;
    });
    if (claimed) return code;
  }
  throw Object.assign(new Error('Nao consegui criar seu codigo agora.'), { status: 503 });
}

// Amigo indicado fez a primeira corrida finalizada: vale 1 participacao no sorteio do mes.
async function qualifyReferral(customerId) {
  const customerRef = db.collection('clientes').doc(String(customerId || ''));
  const customer = (await customerRef.get()).data() || {};
  if (!customer.indicadoPor || customer.indicacaoQualificadaEmMs) return false;
  const finished = await db.collection('corridas').where('telefoneCliente', '==', customerRef.id).where('status', '==', 'finalizada').limit(1).get();
  if (finished.empty) return false;
  const referrerRef = db.collection('clientes').doc(customer.indicadoPor);
  return db.runTransaction(async (tx) => {
    const [fresh, referrer] = await Promise.all([tx.get(customerRef), tx.get(referrerRef)]);
    if (fresh.data()?.indicacaoQualificadaEmMs || !referrer.exists) return false;
    const now = Date.now();
    tx.set(customerRef, { indicacaoQualificadaEmMs: now }, { merge: true });
    tx.set(referrerRef, { indicacoesQualificadas: admin.firestore.FieldValue.increment(1) }, { merge: true });
    tx.set(db.collection('indicacoes').doc(customerRef.id), {
      indicadorId: referrerRef.id, indicadorNome: cleanText(referrer.data()?.nome || 'Cliente', 80),
      indicadoNome: cleanText(fresh.data()?.nome || 'Cliente', 80), indicadoFinal: customerRef.id.slice(-4),
      qualificadaEmMs: now, mes: monthKey(now)
    });
    return true;
  });
}

async function qualifyReferralFromRide(rideId) {
  const ride = (await db.collection('corridas').doc(String(rideId || '')).get()).data() || {};
  if (ride.status === 'finalizada' && ride.telefoneCliente) await qualifyReferral(onlyDigits(ride.telefoneCliente));
}

// Tela "Indique e ganhe": codigo, link e amigos indicados.
app.get('/api/customers/me/referral', createRideLimiter, async (req, res, next) => {
  try {
    const header = String(req.header('authorization') || '');
    const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    if (!token) return res.status(401).json({ error: 'cliente_login_obrigatorio' });
    const session = await findCustomerSession(token);
    if (!session || !customerProfileComplete(session.customer)) return res.status(401).json({ error: 'sessao_cliente_invalida' });
    const codigo = await customerReferralCode(session.customerSnap.ref, session.customer);
    const invited = await db.collection('clientes').where('indicadoPor', '==', session.customerId).limit(50).get();
    let checks = 0;
    const amigos = [];
    for (const doc of invited.docs) {
      const data = doc.data() || {};
      let qualificadaEmMs = Number(data.indicacaoQualificadaEmMs || 0);
      if (!qualificadaEmMs && checks < 10) {
        checks += 1;
        if (await qualifyReferral(doc.id).catch(() => false)) qualificadaEmMs = Date.now();
      }
      amigos.push({ nome: String(data.nome || 'Amigo').split(/\s+/)[0], andou: !!qualificadaEmMs, desdeMs: Number(data.indicadoEmMs || 0), qualificadaEmMs });
    }
    amigos.sort((a, b) => b.desdeMs - a.desdeMs);
    const mes = monthKey();
    const base = process.env.APP_BASE_URL ? appUrl('/') : 'https://nexusmotoja.com.br/';
    return res.json({
      ok: true, codigo, link: `${base}?indicacao=${codigo}`, amigos, mes,
      participacoesMes: amigos.filter((a) => a.andou && monthKey(a.qualificadaEmMs) === mes).length,
      totalAndaram: amigos.filter((a) => a.andou).length
    });
  } catch (error) {
    return next(error);
  }
});

// ---------- Meus cartoes (cartao salvo, cobrado na conta MotoJa) ----------
function rideCardAmounts(ride = {}) {
  const split = rideSplitAmounts(ride.pagamento?.total || ride.valor, ride.km, timestampMs(ride.criadaEm));
  return { total: split.total, appFee: split.appFee, driverAmount: split.driverAmount };
}

// Cartao aprovado: o link de pagamento da corrida para de aceitar (evita pagar duas vezes).
async function expireRidePreference(ride = {}) {
  const preferenceId = String(ride.pagamento?.preferenceId || '');
  if (!preferenceId) return;
  let token = process.env.MP_OWNER_ACCESS_TOKEN || '';
  if (ride.pagamento?.receiver !== 'motoja_owner') {
    const driverSnap = await db.collection('motoboys').doc(onlyDigits(ride.motoboyCpf)).get();
    token = driverSnap.data()?.mercadoPago?.accessToken || '';
  }
  if (!token) return;
  await mpFetch(`/checkout/preferences/${encodeURIComponent(preferenceId)}`, {
    token,
    method: 'PUT',
    body: { expires: true, expiration_date_to: new Date(Date.now() - 60000).toISOString() }
  });
}

const customerCards = createCustomerCards({
  db,
  admin,
  mpApi: MP_API,
  ownerToken: () => String(process.env.MP_OWNER_ACCESS_TOKEN || '').trim(),
  publicKey: () => String(process.env.MP_OWNER_PUBLIC_KEY || '').trim(),
  hashSecret,
  safeEqual,
  validCpf,
  rideAmounts: rideCardAmounts,
  webhookUrl: mercadoPagoWebhookUrl,
  expireRidePreference
});

async function cardCustomerSession(req) {
  const header = String(req.header('authorization') || '');
  const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
  const session = token ? await findCustomerSession(token) : null;
  if (!session || !customerProfileComplete(session.customer)) {
    const error = new Error('Entre na sua conta para usar cartão.');
    error.status = 401;
    error.code = 'cliente_login_obrigatorio';
    throw error;
  }
  return session;
}

app.get('/api/payments/card-config', (_req, res) => {
  res.set('cache-control', 'no-store');
  res.json({ ok: true, ...customerCards.config() });
});

app.get('/api/customers/me/cards', createRideLimiter, async (req, res, next) => {
  try {
    res.set('cache-control', 'no-store');
    const session = await cardCustomerSession(req);
    return res.json({ ok: true, ...customerCards.config(), cartoes: customerCards.list(session.customer) });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/customers/me/cards', createRideLimiter, async (req, res, next) => {
  try {
    const session = await cardCustomerSession(req);
    return res.status(201).json({ ok: true, ...await customerCards.add(session, req.body) });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/customers/me/cards/:cardId/remove', createRideLimiter, async (req, res, next) => {
  try {
    const session = await cardCustomerSession(req);
    return res.json({ ok: true, ...await customerCards.remove(session, req.params.cardId) });
  } catch (error) {
    return next(error);
  }
});

// Exclusao de conta do cliente (exigida pelo Google Play). Bloqueia se houver corrida
// pendente ou aceita; apaga cartoes salvos, cadastro e sessoes. Vale tambem para
// cadastro incompleto (por isso nao usa cardCustomerSession).
app.post('/api/customers/me/excluir-conta', createRideLimiter, async (req, res, next) => {
  try {
    const header = String(req.header('authorization') || '');
    const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    const session = token ? await findCustomerSession(token) : null;
    if (!session) return res.status(401).json({ error: 'cliente_login_obrigatorio', message: 'Entre na sua conta para excluir.' });
    const ativas = await db.collection('corridas')
      .where('telefoneCliente', '==', session.customerId)
      .where('status', 'in', ['pendente', 'aceita', 'retirada'])
      .limit(1).get();
    if (!ativas.empty) {
      return res.status(409).json({ error: 'exclusao_bloqueada', message: 'Você tem uma corrida em andamento ou procurando motoboy. Cancele ou espere terminar antes de excluir a conta.' });
    }
    await customerCards.purgeAccount(session);
    if (session.customer.cpfHash) await db.collection('customerCpf').doc(session.customer.cpfHash).delete().catch(() => {});
    await session.customerSnap.ref.delete();
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/rides/:rideId/card-payment', createRideLimiter, async (req, res, next) => {
  try {
    const session = await cardCustomerSession(req);
    const result = await customerCards.payRide(session, req.params.rideId, req.body, {
      deviceSessionId: String(req.header('x-meli-session-id') || '')
    });
    rideStatusCache.delete(String(req.params.rideId || ''));
    return res.status(result.aprovado ? 200 : 402).json(result);
  } catch (error) {
    return next(error);
  }
});

// Repasses: corridas pagas na conta da MotoJa (cartao salvo ou link da conta MotoJa)
// que a MotoJa ainda deve ao motoboy.
app.get('/api/admin/food-summary', assertOwner, async (req, res, next) => {
  try {
    res.set('cache-control', 'no-store');
    res.json(await buscarResumoFood({ dias: req.query.dias }));
  } catch (error) {
    next(error);
  }
});

// Administração do MotoJÁ Food dentro do painel do dono: o Food confere quais rotas são liberadas.
app.post('/api/admin/food/admin', assertOwner, async (req, res, next) => {
  try {
    res.set('cache-control', 'no-store');
    if (!foodConfigurado()) return res.json({ configurado: false });
    const pedido = { method: req.body?.method === 'POST' ? 'POST' : 'GET', path: String(req.body?.path || '').slice(0, 200), body: req.body?.body || {} };
    return res.json({ configurado: true, ...(await chamarFood('admin', pedido)) });
  } catch (error) {
    return next(error);
  }
});

// Entregas do MotoJÁ Food no app do motoboy: a lista e as ações passam por aqui com o login dele.
async function motoboyDoFood(body = {}) {
  const cpf = onlyDigits(body.driverCpf);
  if (cpf.length !== 11) {
    const error = new Error('CPF do motoboy inválido.');
    error.status = 400;
    throw error;
  }
  const driver = await getDriverWithProof(cpf, body);
  if (driver.status !== 'ativo') {
    const error = new Error('Seu cadastro ainda não foi aprovado para pegar entregas.');
    error.status = 403;
    error.code = 'motoboy_nao_aprovado';
    throw error;
  }
  return motoboyParaFood(cpf, driver, { cidade: canonicalRideCity(driver.cidadeGps, 'conchal'), recebeEntregas: driverServices(driver).entrega });
}

app.post('/api/food/deliveries', async (req, res, next) => {
  try {
    res.set('cache-control', 'no-store');
    const motoboy = await motoboyDoFood(req.body);
    if (!foodConfigurado()) return res.json({ configurado: false, deliveries: [] });
    const lista = await chamarFood('deliveries', motoboy);
    // O telefone do cliente nunca vai para o app do motoboy (conversa pelo chat do pedido).
    (lista.deliveries || []).forEach((entrega) => { if (entrega?.customer) delete entrega.customer.phone; });
    return res.json({ configurado: true, ...lista });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/food/deliveries/:orderId/:acao', createRideLimiter, async (req, res, next) => {
  try {
    const { orderId, acao } = req.params;
    if (!ACOES_FOOD.includes(acao) || !/^[a-zA-Z0-9-]{1,64}$/.test(orderId)) return res.status(404).json({ error: 'nao_encontrado' });
    const motoboy = await motoboyDoFood(req.body);
    if (!foodConfigurado()) return res.status(503).json({ error: 'food_desligado', message: 'O MotoJÁ Food ainda não está ligado.' });
    const corpo = { ...motoboy, code: String(req.body.code || '').slice(0, 8) };
    const resultado = await chamarFood(`deliveries/${orderId}/${acao}`, corpo);
    (resultado.deliveries || []).forEach((entrega) => { if (entrega?.customer) delete entrega.customer.phone; });
    if (acao === 'accept') {
      foodAbertasCache.clear();
      callPush.closed('deliveries', idOfertaFood(orderId)).catch((error) => console.error('call alert close failed', error?.message));
    }
    if (acao === 'deliver') {
      const cpf = onlyDigits(req.body.driverCpf);
      getDriverWithProof(cpf, req.body)
        .then((driver) => sincronizarGanhosFood(cpf, driver, { forcar: true }))
        .catch((error) => console.error('food ganho failed', error?.message));
    }
    return res.json({ configurado: true, ...resultado });
  } catch (error) {
    return next(error);
  }
});

// Chat do pedido do Food pelo app do motoboy: lista (after = última mensagem vista) ou envia (text).
// O telefone do cliente nunca vem para o app: a conversa é pelo chat, como no iFood.
app.post('/api/food/conversa/:orderId', async (req, res, next) => {
  try {
    const { orderId } = req.params;
    if (!/^[a-zA-Z0-9-]{1,64}$/.test(orderId)) return res.status(404).json({ error: 'nao_encontrado' });
    const motoboy = await motoboyDoFood(req.body);
    if (!foodConfigurado()) return res.status(503).json({ error: 'food_desligado' });
    const texto = typeof req.body.text === 'string' ? req.body.text.slice(0, 1200) : '';
    const corpo = texto ? { ...motoboy, text: texto, requestKey: String(req.body.requestKey || '').slice(0, 100) } : { ...motoboy, after: Number(req.body.after) || 0 };
    res.set('cache-control', 'no-store');
    return res.json(await chamarFood(`deliveries/${orderId}/messages`, corpo));
  } catch (error) {
    return next(error);
  }
});

// O Food avisa que o cliente (ou a loja) escreveu no chat de uma entrega de um motoboy MotoJá: push para ele.
app.post('/api/food/mensagem', async (req, res, next) => {
  try {
    if (!chaveFoodConfere(req.get('x-motoja-key'))) return res.status(403).json({ error: 'chave_invalida' });
    const cpf = onlyDigits(req.body?.cpf);
    const orderId = String(req.body?.orderId || '');
    if (cpf.length !== 11 || !/^[a-zA-Z0-9-]{1,64}$/.test(orderId)) return res.status(400).json({ error: 'aviso_invalido' });
    const snap = await db.collection('motoboys').doc(cpf).get();
    const tokens = Object.entries(snap.data()?.fcmTokens || {}).filter(([, info]) => info?.ativo !== false).map(([token]) => token);
    if (!tokens.length) return res.json({ ok: true, sent: 0 });
    const link = process.env.APP_BASE_URL ? appUrl('/motoboy.html?aba=food') : 'https://nexusmotoja.com.br/motoboy.html?aba=food';
    const r = await admin.messaging().sendEachForMulticast(pushChatFood({ orderId, code: String(req.body.code || '').slice(0, 12), from: req.body.from === 'loja' ? 'loja' : 'cliente' }, tokens, link));
    return res.json({ ok: true, sent: r.successCount });
  } catch (error) {
    return next(error);
  }
});

// Ganhos do Food em "Meus ganhos" e no "Hoje": as entregas finalizadas no Food entram no mesmo registro
// das outras entregas (uma vez por pedido). Confere no máximo a cada 10 min por motoboy, ou logo depois
// de ele finalizar uma entrega do Food. Também recupera entregas feitas antes desta atualização.
const foodGanhosVistos = new Map();
const foodGanhosConferidoEm = new Map();
async function sincronizarGanhosFood(cpf, driver, { forcar = false } = {}) {
  if (!foodConfigurado() || !driver) return 0;
  const agora = Date.now();
  if (!forcar && agora - (foodGanhosConferidoEm.get(cpf) || 0) < 10 * 60000) return 0;
  foodGanhosConferidoEm.set(cpf, agora);
  if (foodGanhosConferidoEm.size > 5000) foodGanhosConferidoEm.delete(foodGanhosConferidoEm.keys().next().value);
  const acerto = await chamarFood('settlement', motoboyParaFood(cpf, driver, { cidade: canonicalRideCity(driver.cidadeGps, 'conchal'), recebeEntregas: driverServices(driver).entrega }));
  const vistos = foodGanhosVistos.get(cpf) || new Set();
  foodGanhosVistos.set(cpf, vistos);
  let novos = 0;
  for (const pedido of (Array.isArray(acerto.orders) ? acerto.orders : []).slice(0, 30)) {
    const id = String(pedido?.id || '');
    if (!/^[a-zA-Z0-9-]{1,64}$/.test(id) || vistos.has(id)) continue;
    vistos.add(id);
    const evento = eventoGanhoFood(pedido, dateKeySaoPaulo(new Date(Date.parse(pedido.at) || agora)));
    if (!evento.ganhoCentavos) continue;
    try {
      if (await db.runTransaction((tx) => recordDriverEarning(tx, cpf, evento))) novos += 1;
    } catch (error) {
      vistos.delete(id);
      console.error('food ganho failed', error?.message);
    }
  }
  if (novos) forgetDriverSummary(cpf);
  return novos;
}

// GPS do motoboy durante a entrega do Food (a cada 15 s), para o mapa ao vivo do cliente.
// Fica fora do limite de ações porque chega toda hora; o login do motoboy fica em cache.
app.post('/api/food/posicao/:orderId', async (req, res, next) => {
  try {
    const { orderId } = req.params;
    if (!/^[a-zA-Z0-9-]{1,64}$/.test(orderId)) return res.status(404).json({ error: 'nao_encontrado' });
    const motoboy = await motoboyDoFood(req.body);
    if (!foodConfigurado()) return res.status(503).json({ error: 'food_desligado' });
    const { lat, lon, accuracy, observedAt } = req.body;
    return res.json(await chamarFood(`deliveries/${orderId}/location`, { ...motoboy, lat, lon, accuracy, observedAt }));
  } catch (error) {
    return next(error);
  }
});

// Acerto do Food: quanto o motoboy recebeu em dinheiro que é da loja e da MotoJÁ (ou o que a MotoJÁ deve a ele).
app.post('/api/food/acerto', createRideLimiter, async (req, res, next) => {
  try {
    res.set('cache-control', 'no-store');
    const motoboy = await motoboyDoFood(req.body);
    if (!foodConfigurado()) return res.json({ configurado: false });
    const corpo = req.body.acao === 'paguei'
      ? { ...motoboy, action: 'paid', amount: Number(req.body.valor), note: String(req.body.obs || '').slice(0, 200) }
      : motoboy;
    return res.json({ configurado: true, ...(await chamarFood('settlement', corpo)) });
  } catch (error) {
    return next(error);
  }
});

// O cliente do Food avaliou o motoboy MotoJÁ: entra na mesma média e em "Minha avaliação" do app dele.
app.post('/api/food/avaliacao', async (req, res, next) => {
  try {
    if (!chaveFoodConfere(req.get('x-motoja-key'))) return res.status(403).json({ error: 'chave_invalida' });
    const a = avaliacaoFood(req.body);
    if (!a) return res.status(400).json({ error: 'avaliacao_invalida' });
    const driverRef = db.collection('motoboys').doc(a.cpf);
    const id = `food-${a.orderId}`;
    const criadoEmMs = Date.now();
    const avaliacao = { nota: a.nota, tags: [], comentario: maskChatText(cleanText(a.comentario, 300)), criadoEmMs, origem: 'food' };
    let nova = false;
    await db.runTransaction(async (tx) => {
      const [driverSnap, ja] = await Promise.all([tx.get(driverRef), tx.get(driverRef.collection('avaliacoes').doc(id))]);
      if (!driverSnap.exists || ja.exists) return;
      const inc = admin.firestore.FieldValue.increment;
      tx.set(driverRef.collection('avaliacoes').doc(id), avaliacao);
      tx.set(db.collection('avaliacoesMotoboy').doc(id), { ...avaliacao, rideId: id, motoboyCpf: a.cpf, motoboy: driverSnap.data()?.nome || '', clienteNome: 'Cliente MotoJÁ Food', cidadeOperacao: a.cidade, modalidade: 'food', loja: a.loja });
      tx.set(driverRef, { notaSoma: inc(a.nota), notaQtd: inc(1), notaDist: { [a.nota]: inc(1) }, notaUltimaEmMs: criadoEmMs }, { merge: true });
      nova = true;
    });
    if (nova) adminStateCache = null;
    return res.json({ ok: true, nova });
  } catch (error) {
    return next(error);
  }
});

// O Food avisa que um pedido da frota MotoJÁ ficou pronto: push para quem está Disponível na cidade.
app.post('/api/food/notify', async (req, res, next) => {
  try {
    if (!chaveFoodConfere(req.get('x-motoja-key'))) return res.status(403).json({ error: 'chave_invalida' });
    const aviso = avisoFood(req.body);
    if (!aviso) return res.status(400).json({ error: 'aviso_invalido' });
    const tokens = await availableDriverTokens((data) => driverWantsDeliveryIn(data, aviso.cidade));
    const link = process.env.APP_BASE_URL ? appUrl('/motoboy.html?aba=food') : 'https://nexusmotoja.com.br/motoboy.html?aba=food';
    // Grupos da cidade (Telegram e WhatsApp), como as outras entregas: vai mesmo sem ninguém Disponível.
    avisarGruposFood(aviso, link).catch((error) => console.error('food grupos failed', error?.message));
    if (!tokens.length) return res.json({ ok: true, sent: 0 });
    // Som de chamada ("MotoJá, bora rodar") no Android e no iPhone, igual às outras entregas.
    const tag = `entrega_${idOfertaFood(aviso.orderId)}`;
    const push = { ...pushEntregaFood(aviso, tokens, link), android: androidCallConfig(tag), apns: iosAlert(tag) };
    const r = await callPush.offer(push, { kind: 'deliveries', id: idOfertaFood(aviso.orderId), job: { expiraEmMs: aviso.ate } });
    return res.json({ ok: true, sent: r.successCount });
  } catch (error) {
    return next(error);
  }
});

// Entrega do Food nos grupos dos motoboys da cidade: uma vez por pedido (o Food pode avisar de novo).
const foodGruposAvisados = new Map();
async function avisarGruposFood(aviso, link) {
  const agora = Date.now();
  for (const [id, em] of foodGruposAvisados) if (agora - em > 2 * 60 * 60000) foodGruposAvisados.delete(id);
  // Uma vez por chamada: se a loja chamar de novo (novo prazo), os grupos recebem de novo.
  const chave = `${aviso.orderId}:${aviso.ate}`;
  if (foodGruposAvisados.has(chave)) return;
  foodGruposAvisados.set(chave, agora);
  const texto = textoGrupoFood(aviso, link);
  const envios = [];
  const chat = telegramGroupChat(aviso.cidade);
  if (process.env.TELEGRAM_BOT_TOKEN && chat) {
    envios.push(fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text: texto, disable_web_page_preview: true }), signal: AbortSignal.timeout(10000)
    }));
  }
  const settings = await supportAutomation.config().catch(() => ({}));
  if (settings.enabled && settings.groupAlerts) {
    const grupo = await whatsappGroupFor(aviso.cidade, settings).catch(() => '');
    if (grupo) envios.push(sendEvolutionText(grupo, texto));
  }
  await Promise.allSettled(envios);
}

// O Food pede um WhatsApp para os motoboys da própria loja (números que a loja cadastrou no painel dela).
// Vai pelo mesmo WhatsApp do MotoJá (Evolution). Até 5 números por aviso e 60 mensagens por minuto.
const foodWhatsappSent = [];
app.post('/api/food/whatsapp', async (req, res, next) => {
  try {
    if (!chaveFoodConfere(req.get('x-motoja-key'))) return res.status(403).json({ error: 'chave_invalida' });
    const to = Array.isArray(req.body?.to) ? req.body.to.slice(0, 5) : [];
    const text = String(req.body?.text || '').slice(0, 1200).trim();
    const numbers = [...new Set(to.map((n) => String(n || '').replace(/\D/g, '')).filter((n) => /^\d{10,11}$/.test(n)).map((n) => '55' + n))];
    if (!numbers.length || text.length < 5) return res.status(400).json({ error: 'aviso_invalido' });
    const now = Date.now();
    while (foodWhatsappSent.length && now - foodWhatsappSent[0] > 60000) foodWhatsappSent.shift();
    if (foodWhatsappSent.length + numbers.length > 60) return res.status(429).json({ error: 'muitos_avisos' });
    let sent = 0;
    for (const number of numbers) {
      foodWhatsappSent.push(now);
      try { const r = await sendEvolutionText(number, text); if (r.sent) sent += 1; } catch (error) { console.error('food whatsapp failed', error.message); }
    }
    return res.json({ ok: true, sent });
  } catch (error) {
    return next(error);
  }
});

// Economia do banco: o painel confere os repasses a cada 10 min. A resposta fica guardada ate
// mudar um repasse ou o cadastro (divida) de um motoboy da lista (ver noteDocWrite).
// Repasse dos representantes: R$ 0,50 por entrega finalizada (empresas + avulsas do app, sem plano com motoboy
// fixo), por semana (segunda a domingo) e por cidade. Guardado 5 min; le tambem as semanas ja marcadas como pagas.
app.get('/api/admin/representantes', assertOwner, async (req, res, next) => {
  try {
    const semanas = Math.min(26, Math.max(1, Math.floor(Number(req.query.semanas) || 8)));
    const entregas = await adminCached('representantesEntregas', 5 * 60 * 1000, async () => {
      // Empresas: as finalizadas nas ultimas 26 semanas (o maximo da tela); cada parada da chamada e uma entrega.
      const desde = admin.firestore.Timestamp.fromMillis(Date.now() - 26 * 7 * 86400000);
      const [avulsas, empresas] = await Promise.all([
        db.collection('corridas').where('modalidade', '==', 'entrega_avulsa').get(),
        db.collection('entregas').where('finalizadaEm', '>=', desde).get()
      ]);
      return [
        ...avulsas.docs.map((doc) => doc.data() || {}).filter((ride) => ride.status === 'finalizada')
          .map((ride) => ({ tipo: 'avulsa', quantidade: 1, quandoMs: timestampMs(ride.finalizadaEm) || timestampMs(ride.criadaEm), cidade: rideOperatingCity(ride) })),
        ...empresas.docs.map((doc) => doc.data() || {}).filter(entregaEmpresaNoRepasse)
          .map((delivery) => ({ tipo: 'empresa', quantidade: entregasDaChamada(delivery), quandoMs: timestampMs(delivery.finalizadaEm), cidade: deliveryOperatingCity(delivery) }))
      ];
    });
    const desde = semanaDe(Date.now() - (semanas - 1) * 7 * 86400000);
    const pagos = (await db.collection('repassesRepresentantes').where('semana', '>=', desde).get()).docs.map((doc) => doc.data() || {});
    res.set('cache-control', 'no-store');
    return res.json({ ok: true, valorPorEntrega: REPASSE_POR_ENTREGA, semanas: repasseSemanal(entregas, { semanas, pagos }) });
  } catch (error) {
    return next(error);
  }
});

// Dono marca (ou desmarca) que pagou o representante de uma cidade numa semana.
app.post('/api/admin/representantes/pago', assertOwner, async (req, res, next) => {
  try {
    const semana = String(req.body?.semana || ''), cidade = String(req.body?.cidade || '');
    if (!semanaValida(semana)) return res.status(400).json({ error: 'semana_invalida' });
    if (!SERVED_CITIES.includes(cidade)) return res.status(400).json({ error: 'cidade_invalida' });
    const ref = db.collection('repassesRepresentantes').doc(`${semana}_${cidade}`);
    if (req.body?.pago === false) await ref.delete();
    else await ref.set({ semana, cidade, entregas: Math.max(0, Math.floor(Number(req.body?.entregas) || 0)), valor: money(req.body?.valor), pagoEmMs: Date.now() });
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

app.get('/api/admin/repasses', assertOwner, async (_req, res, next) => {
  try {
    res.set('cache-control', 'no-store');
    if (adminRepassesCache && Date.now() - adminRepassesCache.at < 60 * 60 * 1000) return res.json(adminRepassesCache.payload);
    const startedAt = Date.now();
    const snap = await db.collection('repassesMotoboy').where('status', '==', 'a_pagar').limit(500).get();
    const porMotoboy = new Map();
    snap.docs.forEach((docSnap) => {
      const item = docSnap.data() || {};
      const cpf = onlyDigits(item.motoboyCpf);
      const atual = porMotoboy.get(cpf) || { motoboyCpf: cpf, motoboyNome: item.motoboyNome || 'Motoboy', total: 0, corridas: 0, desdeMs: 0 };
      atual.total = money(atual.total + Number(item.valor || 0));
      atual.corridas += 1;
      atual.desdeMs = atual.desdeMs ? Math.min(atual.desdeMs, Number(item.criadoEmMs || 0)) : Number(item.criadoEmMs || 0);
      porMotoboy.set(cpf, atual);
    });
    // Taxa de corrida em dinheiro que o motoboy deve: sai do repasse (paga o liquido).
    const lista = [...porMotoboy.values()];
    const driverDocs = lista.length ? await db.getAll(...lista.map((item) => db.collection('motoboys').doc(item.motoboyCpf))) : [];
    driverDocs.forEach((docSnap, index) => {
      const divida = Math.max(0, Number(docSnap.data()?.dividaAppCentavos || 0)) / 100;
      lista[index].dividaApp = money(Math.min(divida, lista[index].total));
      lista[index].liquido = money(lista[index].total - lista[index].dividaApp);
    });
    const estornos = await db.collection('repassesMotoboy').where('estornoAposPagamento', '==', true).limit(50).get();
    const payload = {
      ok: true,
      motoboys: lista.sort((a, b) => b.total - a.total),
      estornosAposPagamento: estornos.docs.map((docSnap) => ({ rideId: docSnap.id, ...docSnap.data() }))
    };
    // Algo mudou enquanto lia (gravacao recente): nao guarda, para nao mostrar dado velho.
    if (adminRepassesWrittenAt < startedAt - DOC_WRITE_SETTLE_MS) adminRepassesCache = { at: Date.now(), payload, cpfs: new Set(lista.map((item) => item.motoboyCpf)) };
    return res.json(payload);
  } catch (error) {
    return next(error);
  }
});

app.post('/api/admin/repasses/pagar', assertOwner, async (req, res, next) => {
  try {
    const motoboyCpf = onlyDigits(req.body.motoboyCpf);
    if (motoboyCpf.length !== 11) return res.status(400).json({ error: 'motoboy_invalido' });
    const snap = await db.collection('repassesMotoboy')
      .where('motoboyCpf', '==', motoboyCpf)
      .where('status', '==', 'a_pagar')
      .limit(400)
      .get();
    let total = 0;
    const batch = db.batch();
    snap.docs.forEach((docSnap) => {
      total = money(total + Number(docSnap.data()?.valor || 0));
      batch.set(docSnap.ref, { status: 'pago', pagoEmMs: Date.now() }, { merge: true });
    });
    // Abate a taxa das corridas em dinheiro: o dono paga so o liquido.
    const driverSnap = await db.collection('motoboys').doc(motoboyCpf).get();
    const desconto = money(Math.min(Math.max(0, Number(driverSnap.data()?.dividaAppCentavos || 0)) / 100, total));
    if (!snap.empty && desconto > 0) {
      recordDriverDebt(batch, motoboyCpf, { centavos: -Math.round(desconto * 100), tipo: 'repasse', refId: `${Date.now()}`, descricao: 'Descontado do repasse pago pelo dono' });
    }
    if (!snap.empty) await batch.commit();
    return res.json({ ok: true, corridas: snap.size, total, descontoDividaApp: snap.empty ? 0 : desconto, liquido: money(total - (snap.empty ? 0 : desconto)) });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/car/fare', mapLimiter, async (req, res, next) => {
  try {
    const points = req.body?.points || [];
    const route = await calculateRoute(points);
    const fare = carFare(route.km);
    const quotePayload = {
      points: points.map((point) => ({
        lat: Number(Number(point.lat).toFixed(6)),
        lon: Number(Number(point.lon).toFixed(6))
      })),
      km: route.km,
      period: fare.period,
      rate: fare.rate,
      total: fare.total,
      issuedAtMs: Date.now(),
      expiresAtMs: Date.now() + 10 * 60 * 1000
    };
    return res.json({
      ok: true,
      km: route.km,
      geometry: route.geometry,
      period: fare.period,
      rate: fare.rate,
      total: fare.total,
      label: carFareLabel(fare),
      quoteToken: createCarQuoteToken(quotePayload),
      expiresAtMs: quotePayload.expiresAtMs
    });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/car/customers/device-status', authLimiter, async (req, res, next) => {
  try {
    const deviceId = validDeviceId(req.body.deviceId);
    if (!deviceId) return res.status(400).json({ error: 'aparelho_invalido' });
    const header = String(req.header('authorization') || '');
    const customerToken = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    const session = await findCarCustomerSession(customerToken);
    const authenticated = !!(session && carCustomerProfileComplete(session.customer));
    const completedRides = !authenticated ? await completedCarCustomerRides(deviceId) : 0;
    return res.json({
      ok: true,
      authenticated,
      registrationRequired: !authenticated && completedRides >= CAR_FREE_RIDES,
      completedRides,
      freeRideLimit: CAR_FREE_RIDES,
      customer: authenticated ? publicCarCustomer(session.customer, session.customerId) : null
    });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/car/customers/otp/request', customerOtpLimiter, async (req, res, next) => {
  try {
    const telefoneCliente = onlyDigits(req.body.telefoneCliente).slice(0, 11);
    const deviceId = validDeviceId(req.body.deviceId);
    if (telefoneCliente.length < 10 || telefoneCliente.length > 11 || !deviceId) {
      return res.status(400).json({ error: 'whatsapp_invalido', message: 'Digite um WhatsApp com DDD.' });
    }
    const code = String(crypto.randomInt(100000, 1000000));
    const otpRef = db.collection('carroCustomerOtp').doc(hashSecret(`${telefoneCliente}:${deviceId}`));
    const delivery = await sendEvolutionText(`55${telefoneCliente}`, `Nexus CarroJa: seu codigo de confirmacao e ${code}. Ele vence em 15 minutos. Use sempre o codigo mais recente. Nao compartilhe este codigo.`);
    if (!delivery.sent) {
      return res.status(503).json({ error: 'whatsapp_otp_indisponivel', message: 'A confirmacao pelo WhatsApp esta indisponivel. Fale com o suporte.' });
    }
    await db.runTransaction(async (tx) => {
      const previousSnap = await tx.get(otpRef);
      const previous = previousSnap.data() || {};
      const previousCode = previous.codeHash && Number(previous.expiresAtMs || 0) >= Date.now()
        ? { previousCodeHash: previous.codeHash, previousExpiresAtMs: previous.expiresAtMs }
        : {};
      tx.set(otpRef, {
        telefoneCliente,
        deviceHash: hashSecret(deviceId),
        codeHash: hashSecret(code),
        expiresAtMs: Date.now() + CAR_CUSTOMER_OTP_MS,
        ...previousCode,
        attempts: 0,
        verified: false,
        criadaEm: admin.firestore.FieldValue.serverTimestamp()
      });
    });
    return res.json({ ok: true, message: 'Codigo enviado pelo WhatsApp.' });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/car/customers/otp/verify', authLimiter, async (req, res, next) => {
  try {
    const telefoneCliente = onlyDigits(req.body.telefoneCliente).slice(0, 11);
    const deviceId = validDeviceId(req.body.deviceId);
    const code = onlyDigits(req.body.code).slice(0, 6);
    if (!deviceId || telefoneCliente.length < 10 || code.length !== 6) {
      return res.status(400).json({ error: 'codigo_invalido', message: 'Digite o codigo de 6 numeros.' });
    }
    const otpRef = db.collection('carroCustomerOtp').doc(hashSecret(`${telefoneCliente}:${deviceId}`));
    let verificationToken = '';
    let verificationError = null;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(otpRef);
      const data = snap.data() || {};
      if (!snap.exists || data.expiresAtMs < Date.now() || Number(data.attempts || 0) >= 5) {
        verificationError = { code: 'codigo_expirado', message: 'Codigo expirado. Solicite um novo.' };
        return;
      }
      const suppliedHash = hashSecret(code);
      const currentCodeMatches = safeEqual(suppliedHash, data.codeHash || '');
      const previousCodeMatches = Number(data.previousExpiresAtMs || 0) >= Date.now()
        && safeEqual(suppliedHash, data.previousCodeHash || '');
      if (!currentCodeMatches && !previousCodeMatches) {
        tx.set(otpRef, { attempts: admin.firestore.FieldValue.increment(1) }, { merge: true });
        verificationError = { code: 'codigo_incorreto', message: 'Codigo incorreto. Confira e tente novamente.' };
        return;
      }
      verificationToken = crypto.randomBytes(32).toString('hex');
      tx.set(otpRef, {
        verified: true,
        verificationTokenHash: hashSecret(verificationToken),
        verificationExpiresAtMs: Date.now() + CUSTOMER_VERIFICATION_MS,
        verificadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
    });
    if (verificationError) return res.status(400).json({ error: verificationError.code, message: verificationError.message });
    return res.json({ ok: true, verificationToken });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/car/customers/register', authLimiter, async (req, res, next) => {
  try {
    const nome = cleanText(req.body.nome, 80);
    const telefoneCliente = onlyDigits(req.body.telefoneCliente).slice(0, 11);
    const cpf = onlyDigits(req.body.cpf);
    const birth = validBirthDate(req.body.dataNascimento);
    const fotoCliente = validDriverPhoto(req.body.fotoCliente);
    const password = String(req.body.password || '');
    const deviceId = validDeviceId(req.body.deviceId);
    const verificationToken = String(req.body.verificationToken || '').trim();
    if (!nome || telefoneCliente.length < 10 || !validCpf(cpf) || !birth || !fotoCliente || password.length < 6 || !deviceId) {
      return res.status(400).json({ error: 'dados_cliente_invalidos', message: 'Preencha nome, CPF valido, nascimento, foto e senha com pelo menos 6 caracteres.' });
    }
    const otpRef = db.collection('carroCustomerOtp').doc(hashSecret(`${telefoneCliente}:${deviceId}`));
    const cpfHash = hashSecret(cpf);
    const customerRef = db.collection('carroClientes').doc(telefoneCliente);
    const cpfRef = db.collection('carroCustomerCpf').doc(cpfHash);
    const auth = passwordHash(password);
    const customerData = {
      nome,
      telefoneCliente,
      fotoCliente,
      cpfHash,
      cpfEncrypted: encryptSecret(cpf),
      cpfFinal: cpf.slice(-4),
      dataNascimento: birth.text,
      idadeCadastro: birth.age,
      clienteDeviceId: deviceId,
      whatsappVerificadoEm: admin.firestore.FieldValue.serverTimestamp(),
      passwordSalt: auth.salt,
      passwordHash: auth.hash,
      status: 'ativo',
      cadastradaEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    };
    let registrationError = null;
    await db.runTransaction(async (tx) => {
      const [freshOtpSnap, cpfSnap, customerSnap] = await Promise.all([
        tx.get(otpRef), tx.get(cpfRef), tx.get(customerRef)
      ]);
      const freshOtp = freshOtpSnap.data() || {};
      if (!freshOtpSnap.exists || !freshOtp.verified || freshOtp.verificationExpiresAtMs < Date.now() || !safeEqual(hashSecret(verificationToken), freshOtp.verificationTokenHash || '')) {
        registrationError = { status: 401, code: 'whatsapp_nao_verificado', message: 'Confirme novamente o codigo enviado pelo WhatsApp.' };
        return;
      }
      const cpfOwnerId = String(cpfSnap.data()?.customerId || '');
      if (cpfSnap.exists && cpfOwnerId !== telefoneCliente) {
        registrationError = { status: 409, code: 'cpf_ja_cadastrado', message: 'Este CPF ja possui cadastro. Use a tela de login.' };
        return;
      }
      const currentCpfHash = String(customerSnap.data()?.cpfHash || '');
      if (customerSnap.exists && currentCpfHash && currentCpfHash !== cpfHash) {
        registrationError = { status: 409, code: 'telefone_ja_cadastrado', message: 'Este WhatsApp ja possui uma conta. Use a tela de login ou fale com o suporte.' };
        return;
      }
      tx.set(customerRef, customerData, { merge: true });
      tx.set(cpfRef, { customerId: telefoneCliente, cpfFinal: cpf.slice(-4), atualizadaEm: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
      tx.delete(otpRef);
    });
    if (registrationError) return res.status(registrationError.status).json({ error: registrationError.code, message: registrationError.message });
    const token = await issueCarCustomerSession(customerRef);
    return res.status(201).json({ ok: true, token, customer: publicCarCustomer(customerData, telefoneCliente) });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/car/customers/login', authLimiter, async (req, res, next) => {
  try {
    const cpf = onlyDigits(req.body.cpf);
    const password = String(req.body.password || '');
    const deviceId = validDeviceId(req.body.deviceId);
    if (!validCpf(cpf) || password.length < 6 || !deviceId) {
      return res.status(400).json({ error: 'dados_cliente_invalidos', message: 'Digite CPF e senha.' });
    }
    const snap = await db.collection('carroClientes').where('cpfHash', '==', hashSecret(cpf)).limit(1).get();
    if (snap.empty || !verifyPassword(password, snap.docs[0].data()) || !carCustomerProfileComplete(snap.docs[0].data())) {
      passwordHash(password || crypto.randomBytes(12).toString('hex'));
      return res.status(401).json({ error: 'credenciais_cliente_invalidas', message: 'CPF ou senha incorretos.' });
    }
    await snap.docs[0].ref.set({ clienteDeviceId: deviceId, atualizadaEm: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    const token = await issueCarCustomerSession(snap.docs[0].ref);
    return res.json({ ok: true, token, customer: publicCarCustomer(snap.docs[0].data(), snap.docs[0].id) });
  } catch (error) {
    return next(error);
  }
});

app.get('/api/car/customers/me', assertCarCustomer, async (req, res) => {
  return res.json({ ok: true, customer: publicCarCustomer(req.carCustomer, req.carCustomerId) });
});

app.post('/api/car/customers/logout', assertCarCustomer, async (req, res, next) => {
  try {
    await req.carCustomerSnap.ref.set({
      sessionTokenHash: admin.firestore.FieldValue.delete(),
      sessionIssuedAtMs: admin.firestore.FieldValue.delete(),
      sessionExpiresAtMs: admin.firestore.FieldValue.delete(),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/car/rides', assertCarCustomerOrGuest, createRideLimiter, async (req, res, next) => {
  try {
    const ride = carRidePublicData(req.body);
    const quote = verifyCarQuoteToken(req.body.quoteToken);
    if (!quote || !Array.isArray(quote.points) || quote.points.length < 2) {
      return res.status(400).json({ error: 'cotacao_expirada', message: 'Calcule a rota novamente antes de confirmar.' });
    }
    if (!ride.origem || !ride.destino) {
      return res.status(400).json({ error: 'enderecos_obrigatorios', message: 'Informe local de partida e destino.' });
    }
    const requestedPoints = [
      { lat: ride.origemLat, lon: ride.origemLon },
      { lat: ride.destinoLat, lon: ride.destinoLon }
    ];
    const coordinatesMatch = requestedPoints.every((point, index) => (
      Math.abs(Number(point.lat) - Number(quote.points[index]?.lat)) < 0.000002
      && Math.abs(Number(point.lon) - Number(quote.points[index]?.lon)) < 0.000002
    ));
    if (!coordinatesMatch) {
      return res.status(400).json({ error: 'rota_divergente', message: 'Os pontos mudaram. Calcule a rota novamente.' });
    }
    if (!req.carCustomerAuthenticated) {
      const guestRides = await db.collection('corridasCarro')
        .where('clienteDeviceId', '==', req.carGuestDeviceId)
        .limit(10)
        .get();
      const activeGuestRide = guestRides.docs.find((doc) => ['pendente', 'aceita', 'motorista_chegou', 'em_andamento'].includes(doc.data()?.status));
      if (activeGuestRide) {
        return res.status(409).json({
          error: 'corrida_convidado_em_andamento',
          message: 'Voce ja possui uma corrida em andamento neste aparelho.',
          rideId: activeGuestRide.id
        });
      }
    }
    const requestId = ride.clientRequestId || crypto.randomUUID().replace(/-/g, '');
    const requesterKey = req.carCustomerAuthenticated ? `customer:${req.carCustomerId}` : `guest:${req.carGuestDeviceId}`;
    const ref = db.collection('corridasCarro').doc(hashSecret(`${requesterKey}:${requestId}`).slice(0, 48));
    const split = carRideSplit(quote.total);
    let created = false;
    await db.runTransaction(async (tx) => {
      const existing = await tx.get(ref);
      if (existing.exists) return;
      tx.set(ref, {
        ...ride,
        clientRequestId: requestId,
        passageiroId: req.carCustomerId || '',
        clienteDeviceId: req.carCustomerAuthenticated
          ? validDeviceId(req.carCustomer.clienteDeviceId || req.body.deviceId)
          : req.carGuestDeviceId,
        passageiroConvidado: !req.carCustomerAuthenticated,
        passageiroNome: req.carCustomerAuthenticated ? cleanText(req.carCustomer.nome, 80) : 'Passageiro CarroJa',
        passageiroTelefone: req.carCustomerAuthenticated
          ? onlyDigits(req.carCustomer.telefoneCliente || req.carCustomerId).slice(0, 11)
          : '',
        passageiroFoto: req.carCustomerAuthenticated ? validDriverPhoto(req.carCustomer.fotoCliente) || '' : '',
        km: Number(quote.km),
        valor: money(quote.total),
        tarifaPeriodo: quote.period,
        tarifaPorKm: Number(quote.rate),
        tarifaLabel: carFareLabel(quote),
        ...split,
        status: 'pendente',
        criadaEm: admin.firestore.FieldValue.serverTimestamp(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      });
      created = true;
    });
    if (!created) return res.status(200).json({ ok: true, rideId: ref.id, duplicated: true });
    const push = await notifyCarDriversAboutRide(ref.id, { ...ride, valor: quote.total }).catch((error) => {
      console.error('car driver push failed', error);
      return { sent: 0, failed: 0 };
    });
    adminStateCache = null;
    emitSupportOperationsRefresh();
    return res.status(201).json({ ok: true, rideId: ref.id, push });
  } catch (error) {
    return next(error);
  }
});

app.get('/api/car/rides/:rideId/status', assertCarCustomerOrGuestAccess, async (req, res, next) => {
  try {
    const rideId = String(req.params.rideId || '');
    const snap = (liveJobs.ready('corridasCarro') && liveJobs.doc('corridasCarro', rideId)) || await db.collection('corridasCarro').doc(rideId).get();
    if (!snap.exists) return res.status(404).json({ error: 'corrida_carro_nao_encontrada' });
    const ride = snap.data() || {};
    if (!carRideBelongsToRequester(ride, req)) return res.status(403).json({ error: 'corrida_nao_pertence_ao_passageiro' });
    return res.json({ ok: true, ride: carRideForCustomer(snap.id, ride) });
  } catch (error) {
    return next(error);
  }
});

app.get('/api/car/customers/me/rides', assertCarCustomer, async (req, res, next) => {
  try {
    const snapshot = await db.collection('corridasCarro').where('passageiroId', '==', req.carCustomerId).limit(60).get();
    const rides = snapshot.docs
      .map((doc) => carRideForCustomer(doc.id, doc.data() || {}))
      .sort((a, b) => b.criadaEmMs - a.criadaEmMs);
    return res.json({ ok: true, rides });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/car/rides/:rideId/cancel', assertCarCustomerOrGuestAccess, createRideLimiter, async (req, res, next) => {
  try {
    const ref = db.collection('corridasCarro').doc(String(req.params.rideId || ''));
    let cancelledDriverCpf = '';
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        const error = new Error('Corrida nao encontrada.');
        error.status = 404;
        error.code = 'corrida_carro_nao_encontrada';
        throw error;
      }
      const ride = snap.data() || {};
      if (!carRideBelongsToRequester(ride, req)) {
        const error = new Error('Esta corrida nao pertence a sua conta.');
        error.status = 403;
        error.code = 'corrida_nao_pertence_ao_passageiro';
        throw error;
      }
      if (ride.status === 'em_andamento' || ride.status === 'finalizada') {
        const error = new Error('Corrida iniciada. Fale com o suporte para cancelar com seguranca.');
        error.status = 409;
        error.code = 'corrida_ja_iniciada';
        throw error;
      }
      if (ride.pagamento?.status === 'approved' && ride.pagamento?.valido === true) {
        const error = new Error('O pagamento ja foi aprovado. Fale com o suporte para cancelar e conferir o reembolso.');
        error.status = 409;
        error.code = 'pagamento_aprovado_exige_suporte';
        throw error;
      }
      if (ride.status === 'cancelada') return;
      const driverCpf = onlyDigits(ride.motoristaCpf);
      cancelledDriverCpf = driverCpf;
      const driverRef = driverCpf.length === 11 ? db.collection('carroMotoristas').doc(driverCpf) : null;
      const driverSnap = driverRef ? await tx.get(driverRef) : null;
      tx.set(ref, {
        status: 'cancelada',
        canceladaPor: 'passageiro',
        motivoCancelamento: cleanText(req.body.reason || 'Cancelada pelo passageiro', 180),
        canceladaEm: admin.firestore.FieldValue.serverTimestamp(),
        rastreamentoAtivo: false,
        motoristaLocalizacao: admin.firestore.FieldValue.delete(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      if (driverRef && driverSnap?.exists) {
        tx.set(driverRef, {
          corridaAtivaId: admin.firestore.FieldValue.delete(),
          corridaAtivaDesde: admin.firestore.FieldValue.delete(),
          atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
      }
    });
    clearCarDriverCache(cancelledDriverCpf);
    adminStateCache = null;
    emitSupportOperationsRefresh();
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/car/rides/:rideId/accept', createRideLimiter, async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.body.driverCpf);
    const driver = await getApprovedCarDriver(driverCpf, req.body);
    if (!driver.mercadoPago?.accessToken) {
      return res.status(409).json({
        error: 'motorista_sem_mercado_pago',
        message: 'Conecte sua conta Mercado Pago antes de aceitar corridas de carro.'
      });
    }
    const active = await db.collection('corridasCarro').where('motoristaCpf', '==', driverCpf).limit(20).get();
    if (active.docs.some((doc) => ['aceita', 'motorista_chegou', 'em_andamento'].includes(doc.data()?.status))) {
      return res.status(409).json({ error: 'motorista_ja_tem_corrida', message: 'Finalize sua corrida atual antes de aceitar outra.' });
    }
    const ref = db.collection('corridasCarro').doc(String(req.params.rideId || ''));
    const driverRef = db.collection('carroMotoristas').doc(driverCpf);
    let acceptedRide;
    await db.runTransaction(async (tx) => {
      const [snap, freshDriverSnap] = await Promise.all([tx.get(ref), tx.get(driverRef)]);
      if (!snap.exists) {
        const error = new Error('Corrida nao encontrada.');
        error.status = 404;
        error.code = 'corrida_carro_nao_encontrada';
        throw error;
      }
      const ride = snap.data() || {};
      acceptedRide = ride;
      if (ride.status !== 'pendente') {
        const error = new Error('Outro motorista aceitou esta corrida.');
        error.status = 409;
        error.code = 'corrida_carro_indisponivel';
        throw error;
      }
      const freshDriver = freshDriverSnap.data() || {};
      const lockedRideId = String(freshDriver.corridaAtivaId || '');
      if (lockedRideId && lockedRideId !== ref.id) {
        const lockedSnap = await tx.get(db.collection('corridasCarro').doc(lockedRideId));
        if (lockedSnap.exists && ['aceita', 'motorista_chegou', 'em_andamento'].includes(lockedSnap.data()?.status)) {
          const error = new Error('Finalize sua corrida atual antes de aceitar outra.');
          error.status = 409;
          error.code = 'motorista_ja_tem_corrida';
          throw error;
        }
      }
      tx.set(ref, {
        status: 'aceita',
        motorista: cleanText(driver.nome, 80),
        motoristaCpf: driverCpf,
        motoristaTelefone: onlyDigits(driver.telefone).slice(0, 11),
        motoristaFoto: validDriverPhoto(driver.fotoMotoboy) || '',
        carro: {
          modelo: cleanText(driver.carro?.modelo, 80),
          ano: cleanText(driver.carro?.ano, 4),
          placa: cleanText(driver.carro?.placa, 8).toUpperCase(),
          cor: cleanText(driver.carro?.cor, 40),
          fotoCarro: validDriverPhoto(driver.carro?.fotoCarro) || ''
        },
        aceitaEm: admin.firestore.FieldValue.serverTimestamp(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      tx.set(driverRef, {
        corridaAtivaId: ref.id,
        corridaAtivaDesde: admin.firestore.FieldValue.serverTimestamp(),
        atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
    });
    try {
      const payment = await createCarPaymentPreference(ref.id, acceptedRide, driverCpf);
      await ref.set({
        pagamentoModo: 'mercadopago',
        pagamento: {
          provider: 'mercadopago', receiver: 'car_driver', preferenceId: payment.preferenceId,
          initPoint: payment.initPoint, sandboxInitPoint: payment.sandboxInitPoint,
          status: 'preference_created', valido: false, total: payment.total,
          appFee: payment.appFee, driverAmount: payment.driverAmount,
          criadoEm: admin.firestore.FieldValue.serverTimestamp()
        },
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
    } catch (paymentError) {
      await db.runTransaction(async (tx) => {
        const [rideSnap, carDriverSnap] = await Promise.all([tx.get(ref), tx.get(driverRef)]);
        if (rideSnap.exists && rideSnap.data()?.status === 'aceita' && onlyDigits(rideSnap.data()?.motoristaCpf) === driverCpf) {
          tx.set(ref, {
            status: 'pendente', motorista: '', motoristaCpf: '', motoristaTelefone: '', motoristaFoto: '', carro: {},
            aceitaEm: admin.firestore.FieldValue.delete(), atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
          }, { merge: true });
        }
        if (carDriverSnap.exists && String(carDriverSnap.data()?.corridaAtivaId || '') === ref.id) {
          tx.set(driverRef, {
            corridaAtivaId: admin.firestore.FieldValue.delete(), corridaAtivaDesde: admin.firestore.FieldValue.delete(),
            atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
          }, { merge: true });
        }
      });
      throw paymentError;
    }
    clearCarDriverCache(driverCpf);
    adminStateCache = null;
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

async function updateCarRideDriverState(req, res, next, config) {
  try {
    const driverCpf = onlyDigits(req.body.driverCpf);
    await getApprovedCarDriver(driverCpf, req.body);
    const ref = db.collection('corridasCarro').doc(String(req.params.rideId || ''));
    const driverRef = db.collection('carroMotoristas').doc(driverCpf);
    await db.runTransaction(async (tx) => {
      const [snap, driverSnap] = await Promise.all([tx.get(ref), tx.get(driverRef)]);
      if (!snap.exists) {
        const error = new Error('Corrida nao encontrada.');
        error.status = 404;
        error.code = 'corrida_carro_nao_encontrada';
        throw error;
      }
      const ride = snap.data() || {};
      if (onlyDigits(ride.motoristaCpf) !== driverCpf) {
        const error = new Error('Esta corrida nao pertence a este motorista.');
        error.status = 403;
        error.code = 'corrida_nao_pertence_ao_motorista';
        throw error;
      }
      if (!config.from.includes(ride.status)) {
        const error = new Error(config.invalidMessage);
        error.status = 409;
        error.code = 'status_corrida_invalido';
        throw error;
      }
      if (config.requiresPayment && !(ride.pagamento?.status === 'approved' && ride.pagamento?.valido === true)) {
        const error = new Error('Aguarde o passageiro concluir o pagamento no Mercado Pago antes de iniciar.');
        error.status = 409;
        error.code = 'pagamento_ainda_nao_aprovado';
        throw error;
      }
      if (config.recordEarning) {
        const earningEvent = driverEarningEvent('carro', ref.id, ride, Date.now());
        await recordDriverEarning(tx, driverCpf, earningEvent);
      }
      tx.set(ref, {
        status: config.to,
        [config.timestampField]: admin.firestore.FieldValue.serverTimestamp(),
        ...(config.recordEarning ? {
          ganhoContabilizadoEm: admin.firestore.FieldValue.serverTimestamp(),
          rastreamentoAtivo: false,
          motoristaLocalizacao: admin.firestore.FieldValue.delete()
        } : {}),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      if (config.recordEarning && driverSnap.exists) {
        tx.set(driverRef, {
          corridaAtivaId: admin.firestore.FieldValue.delete(),
          corridaAtivaDesde: admin.firestore.FieldValue.delete(),
          atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
      }
    });
    if (config.recordEarning) clearCarDriverCache(driverCpf);
    adminStateCache = null;
    return res.json({ ok: true, status: config.to });
  } catch (error) {
    return next(error);
  }
}

app.post('/api/car/rides/:rideId/arrived', createRideLimiter, (req, res, next) => updateCarRideDriverState(req, res, next, {
  from: ['aceita'], to: 'motorista_chegou', timestampField: 'motoristaChegouEm', invalidMessage: 'A corrida precisa estar aceita.'
}));

app.post('/api/car/rides/:rideId/start', createRideLimiter, (req, res, next) => updateCarRideDriverState(req, res, next, {
  from: ['aceita', 'motorista_chegou'], to: 'em_andamento', timestampField: 'iniciadaEm', invalidMessage: 'A corrida nao pode ser iniciada agora.', requiresPayment: true
}));

app.post('/api/car/rides/:rideId/finish', createRideLimiter, (req, res, next) => updateCarRideDriverState(req, res, next, {
  from: ['em_andamento'], to: 'finalizada', timestampField: 'finalizadaEm', invalidMessage: 'Inicie a corrida antes de finalizar.', recordEarning: true
}));

app.post('/api/car/rides/:rideId/location', createRideLimiter, async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.body.driverCpf);
    await getApprovedCarDriver(driverCpf, req.body);
    const latitude = Number(req.body.latitude);
    const longitude = Number(req.body.longitude);
    if (!validCoordinate({ lat: latitude, lon: longitude })) return res.status(400).json({ error: 'localizacao_invalida' });
    const ref = db.collection('corridasCarro').doc(String(req.params.rideId || ''));
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'corrida_carro_nao_encontrada' });
    const ride = snap.data() || {};
    if (onlyDigits(ride.motoristaCpf) !== driverCpf || !['aceita', 'motorista_chegou', 'em_andamento'].includes(ride.status)) {
      return res.status(409).json({ error: 'rastreamento_nao_permitido' });
    }
    await ref.set({
      motoristaLocalizacao: {
        latitude,
        longitude,
        accuracy: Math.max(0, Number(req.body.accuracy || 0)),
        clientTimestampMs: Number(req.body.clientTimestampMs || Date.now()),
        serverTimestampMs: Date.now()
      },
      rastreamentoAtivo: true,
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/car/rides/:rideId/driver-cancel', createRideLimiter, async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.body.driverCpf);
    await getApprovedCarDriver(driverCpf, req.body);
    const ref = db.collection('corridasCarro').doc(String(req.params.rideId || ''));
    const driverRef = db.collection('carroMotoristas').doc(driverCpf);
    await db.runTransaction(async (tx) => {
      const [snap, driverSnap] = await Promise.all([tx.get(ref), tx.get(driverRef)]);
      if (!snap.exists) {
        const error = new Error('Corrida nao encontrada.');
        error.status = 404;
        throw error;
      }
      const ride = snap.data() || {};
      if (onlyDigits(ride.motoristaCpf) !== driverCpf) {
        const error = new Error('Esta corrida nao pertence a este motorista.');
        error.status = 403;
        throw error;
      }
      if (ride.status === 'em_andamento') {
        const error = new Error('Corrida iniciada. Fale com o suporte antes de cancelar.');
        error.status = 409;
        throw error;
      }
      if (ride.pagamento?.status === 'approved' && ride.pagamento?.valido === true) {
        const error = new Error('Pagamento aprovado. Fale com o suporte antes de cancelar para proteger o passageiro e o motorista.');
        error.status = 409;
        error.code = 'pagamento_aprovado_exige_suporte';
        throw error;
      }
      if (!['aceita', 'motorista_chegou'].includes(ride.status)) return;
      tx.set(ref, {
        status: 'pendente',
        motorista: '',
        motoristaCpf: '',
        motoristaTelefone: '',
        motoristaFoto: '',
        carro: {},
        aceitaEm: null,
        motoristaChegouEm: null,
        rastreamentoAtivo: false,
        motoristaLocalizacao: admin.firestore.FieldValue.delete(),
        cancelamentosMotorista: admin.firestore.FieldValue.increment(1),
        ultimoCancelamentoMotoristaCpf: driverCpf,
        motivoReabertura: cleanText(req.body.reason || 'Motorista cancelou antes do inicio', 180),
        reabertaEm: admin.firestore.FieldValue.serverTimestamp(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      if (driverSnap.exists) {
        tx.set(driverRef, {
          corridaAtivaId: admin.firestore.FieldValue.delete(),
          corridaAtivaDesde: admin.firestore.FieldValue.delete(),
          atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
      }
    });
    clearCarDriverCache(driverCpf);
    const rideSnap = await ref.get();
    notifyCarDriversAboutRide(ref.id, rideSnap.data() || {}).catch((error) => console.error('car reopen push failed', error));
    adminStateCache = null;
    return res.json({ ok: true, status: 'pendente' });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/admin/car/rides/:rideId/cancel', assertOwner, async (req, res, next) => {
  try {
    const reason = cleanText(req.body.reason, 250);
    if (!reason) return res.status(400).json({ error: 'motivo_obrigatorio', message: 'Informe o motivo do cancelamento.' });
    const ref = db.collection('corridasCarro').doc(String(req.params.rideId || ''));
    let cancelledDriverCpf = '';
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        const error = new Error('Corrida de carro nao encontrada.');
        error.status = 404;
        throw error;
      }
      const ride = snap.data() || {};
      if (ride.status === 'finalizada') {
        const error = new Error('Corrida ja finalizada.');
        error.status = 409;
        throw error;
      }
      if (ride.pagamento?.status === 'approved' && ride.pagamento?.valido === true) {
        const error = new Error('Pagamento aprovado. Confira ou estorne no Mercado Pago antes de cancelar.');
        error.status = 409;
        error.code = 'pagamento_aprovado_exige_estorno';
        throw error;
      }
      if (ride.status === 'cancelada') return;
      const driverCpf = onlyDigits(ride.motoristaCpf);
      cancelledDriverCpf = driverCpf;
      const driverRef = driverCpf.length === 11 ? db.collection('carroMotoristas').doc(driverCpf) : null;
      const driverSnap = driverRef ? await tx.get(driverRef) : null;
      tx.set(ref, {
        status: 'cancelada',
        canceladaPor: 'dono',
        motivoCancelamento: reason,
        canceladaEm: admin.firestore.FieldValue.serverTimestamp(),
        rastreamentoAtivo: false,
        motoristaLocalizacao: admin.firestore.FieldValue.delete(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      if (driverRef && driverSnap?.exists) {
        tx.set(driverRef, {
          corridaAtivaId: admin.firestore.FieldValue.delete(),
          corridaAtivaDesde: admin.firestore.FieldValue.delete(),
          atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
      }
    });
    clearCarDriverCache(cancelledDriverCpf);
    adminStateCache = null;
    emitSupportOperationsRefresh();
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/admin/car/rides/:rideId/force-finish', assertOwner, async (req, res, next) => {
  try {
    const reason = cleanText(req.body.reason, 250);
    if (!reason) return res.status(400).json({ error: 'motivo_obrigatorio', message: 'Informe o motivo da finalizacao.' });
    const ref = db.collection('corridasCarro').doc(String(req.params.rideId || ''));
    let finishedDriverCpf = '';
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        const error = new Error('Corrida de carro nao encontrada.');
        error.status = 404;
        throw error;
      }
      const ride = snap.data() || {};
      if (ride.status === 'finalizada') return;
      if (!(ride.pagamento?.status === 'approved' && ride.pagamento?.valido === true)) {
        const error = new Error('Nao finalize manualmente antes da confirmacao do pagamento Mercado Pago.');
        error.status = 409;
        error.code = 'pagamento_ainda_nao_aprovado';
        throw error;
      }
      const driverCpf = onlyDigits(ride.motoristaCpf);
      finishedDriverCpf = driverCpf;
      if (driverCpf.length !== 11 || !['aceita', 'motorista_chegou', 'em_andamento'].includes(ride.status)) {
        const error = new Error('Vincule um motorista e confirme a corrida antes de finalizar.');
        error.status = 409;
        throw error;
      }
      const driverRef = db.collection('carroMotoristas').doc(driverCpf);
      const driverSnap = await tx.get(driverRef);
      const performedAtMs = timestampMs(ride.iniciadaEm) || timestampMs(ride.aceitaEm) || timestampMs(ride.criadaEm) || Date.now();
      const performedAt = admin.firestore.Timestamp.fromMillis(performedAtMs);
      const earningEvent = driverEarningEvent('carro', ref.id, ride, performedAtMs);
      await recordDriverEarning(tx, driverCpf, earningEvent);
      tx.set(ref, {
        status: 'finalizada',
        finalizadaEm: performedAt,
        realizadaEm: performedAt,
        finalizadaPeloDonoEm: admin.firestore.FieldValue.serverTimestamp(),
        motivoFinalizacaoManual: reason,
        ganhoContabilizadoEm: admin.firestore.FieldValue.serverTimestamp(),
        motoristaLocalizacao: admin.firestore.FieldValue.delete(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      if (driverSnap.exists) {
        tx.set(driverRef, {
          corridaAtivaId: admin.firestore.FieldValue.delete(),
          corridaAtivaDesde: admin.firestore.FieldValue.delete(),
          atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
      }
    });
    clearCarDriverCache(finishedDriverCpf);
    adminStateCache = null;
    emitSupportOperationsRefresh();
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/admin/rides/:rideId/force-finish', assertOwner, async (req, res, next) => {
  try {
    const reason = cleanText(req.body.reason || 'Finalizada manualmente pelo dono', 250);
    const manualDriverCpf = onlyDigits(req.body.driverCpf);
    const requestedValue = money(req.body.valor);
    if (!reason) return res.status(400).json({ error: 'motivo_obrigatorio', message: 'Informe o motivo para finalizar pelo painel.' });

    const rideRef = db.collection('corridas').doc(String(req.params.rideId || ''));
    let finishedDriverCpf = '';

    await db.runTransaction(async (tx) => {
      const snap = await tx.get(rideRef);
      if (!snap.exists) {
        const error = new Error('Corrida nao encontrada.');
        error.status = 404;
        throw error;
      }
      const ride = snap.data() || {};
      if (ride.status === 'finalizada') {
        const error = new Error('Corrida ja foi finalizada.');
        error.status = 409;
        throw error;
      }

      let driverCpf = onlyDigits(ride.motoboyCpf);
      let driverData = null;
      let driverRef = null;
      let driverSnap = null;

      if (driverCpf.length === 11) {
        driverRef = db.collection('motoboys').doc(driverCpf);
        driverSnap = await tx.get(driverRef);
        const existingDriver = driverSnap.exists ? (driverSnap.data() || {}) : {};
        driverData = {
          nome: ride.motoboy || existingDriver.nome || '',
          cpf: driverCpf,
          cnh: ride.motoboyCnh || existingDriver.cnh || '',
          telefone: onlyDigits(ride.motoboyTelefone || existingDriver.telefone),
          fotoMotoboy: ride.motoboyFoto || existingDriver.fotoMotoboy || ''
        };
      } else {
        if (manualDriverCpf.length !== 11) {
          const error = new Error('Informe o CPF do motoboy cadastrado que fez esta corrida.');
          error.status = 400;
          throw error;
        }
        driverRef = db.collection('motoboys').doc(manualDriverCpf);
        driverSnap = await tx.get(driverRef);
        if (!driverSnap.exists) {
          const error = new Error('Motoboy nao cadastrado. Cadastre o motoboy antes de finalizar esta corrida.');
          error.status = 404;
          throw error;
        }
        const foundDriver = driverSnap.data() || {};
        driverCpf = manualDriverCpf;
        driverData = {
          nome: cleanText(foundDriver.nome || ''),
          cpf: driverCpf,
          cnh: onlyDigits(foundDriver.cnh),
          telefone: onlyDigits(foundDriver.telefone),
          fotoMotoboy: foundDriver.fotoMotoboy || ''
        };
      }

      finishedDriverCpf = driverCpf;
      const valorOriginal = money(ride.pagamento?.total || ride.valor || 0);
      const valor = requestedValue > 0 ? requestedValue : valorOriginal;
      if (valor <= 0) {
        const error = new Error('Valor da corrida invalido.');
        error.status = 400;
        throw error;
      }

      const split = rideSplitAmounts(valor, ride.km, timestampMs(ride.criadaEm));
      const performedAtMs = timestampMs(ride.aceitaEm) || timestampMs(ride.criadaEm) || Date.now();
      const performedAt = admin.firestore.Timestamp.fromMillis(performedAtMs);

      const earningEvent = driverEarningEvent(
        'corrida',
        rideRef.id,
        { ...ride, valor, ganhoMotoboy: split.driverAmount },
        performedAtMs
      );
      await recordDriverEarning(tx, driverCpf, earningEvent);

      tx.set(rideRef, {
        status: 'finalizada',
        motoboy: driverData.nome,
        motoboyCpf: driverData.cpf,
        motoboyCnh: driverData.cnh,
        motoboyTelefone: driverData.telefone,
        motoboyFoto: driverData.fotoMotoboy,
        finalizadaEm: performedAt,
        realizadaEm: performedAt,
        finalizadaPeloDonoEm: admin.firestore.FieldValue.serverTimestamp(),
        motivoFinalizacaoManual: reason,
        rastreamentoAtivo: false,
        motoboyLocalizacao: admin.firestore.FieldValue.delete(),
        localizacaoAtualizadaEm: admin.firestore.FieldValue.delete(),
        ganhoContabilizadoEm: admin.firestore.FieldValue.serverTimestamp(),
        ganhoMotoboy: split.driverAmount,
        ganhoApp: split.appFee,
        percentualMotoboy: split.driverPercent,
        percentualApp: split.appPercent,
        valorMotoboy: split.driverAmount,
        valorApp: split.appFee,
        valor,
        pagamento: {
          ...(ride.pagamento || {}),
          status: 'approved',
          metodo: ride.pagamento?.metodo || 'ajuste_manual_dono',
          aprovadoPeloDonoEm: admin.firestore.FieldValue.serverTimestamp(),
          motivoAprovacaoManual: reason
        },
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });

      if (driverSnap && driverSnap.exists) {
        tx.set(driverRef, {
          corridaAtivaId: admin.firestore.FieldValue.delete(),
          atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
      }
    });

    clearDriverProofCache(finishedDriverCpf);
    adminStateCache = null;
    emitSupportOperationsRefresh();
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

// Corrida paga pelo app (conta do motoboy) cuja cobranca da taxa em dinheiro nao foi baixada
// (o aviso do Mercado Pago chegou sem o campo esperado): da baixa uma vez, conferindo tudo de novo.
async function settleRideDebtFromPayment(rideRef, payment) {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(rideRef);
    if (!snap.exists) return 0;
    const ride = snap.data() || {};
    const anterior = ride.pagamento || {};
    const cpf = onlyDigits(ride.motoboyCpf);
    const cobranca = money(payment?.metadata?.cobranca_divida ?? 0);
    if (anterior.dividaDescontadaEm || cobranca <= 0 || cpf.length !== 11 || payment?.status !== 'approved' || payment?.metadata?.payment_kind) return 0;
    if (onlyDigits(payment.metadata?.driver_cpf) && onlyDigits(payment.metadata.driver_cpf) !== cpf) return 0;
    if (anterior.paymentId && String(anterior.paymentId) !== String(payment.id)) return 0;
    const esperado = money(anterior.total || ride.valor || 0);
    if (!(esperado > 0) || Math.abs(money(payment.transaction_amount) - esperado) > 0.01) return 0;
    const appFee = money(payment.metadata?.app_fee || anterior.appFee || 0);
    const taxa = mpCollectedFee(payment);
    if (taxa !== null && taxa + 0.01 < money(appFee + cobranca)) return 0;
    tx.set(rideRef, { pagamento: { cobrancaDividaApp: cobranca, dividaDescontadaEm: admin.firestore.FieldValue.serverTimestamp() } }, { merge: true });
    recordDriverDebt(tx, cpf, { centavos: -Math.round(cobranca * 100), tipo: 'desconto', refId: rideRef.id, descricao: `Descontado da corrida de ${ride.nome || 'cliente'}` });
    return cobranca;
  });
}

// Uma vez: confere as corridas pagas pelo app dos motoboys que ainda devem taxa em dinheiro.
async function repairUnsettledRideDebts() {
  const flagRef = db.collection('config').doc('reparoDividaApp');
  if ((await flagRef.get()).data()?.v1) return { skipped: true };
  const devedores = await db.collection('motoboys').where('dividaAppCentavos', '>', 0).limit(100).get();
  let baixas = 0;
  for (const driverDoc of devedores.docs) {
    const sellerToken = driverDoc.data()?.mercadoPago?.accessToken;
    if (!sellerToken) continue;
    const rides = await db.collection('corridas').where('motoboyCpf', '==', driverDoc.id).where('status', '==', 'finalizada').limit(40).get();
    for (const rideDoc of rides.docs) {
      const ride = rideDoc.data() || {};
      const p = ride.pagamento || {};
      if (ride.pagoEmDinheiro || p.dividaDescontadaEm || p.receiver === 'motoja_owner' || p.status !== 'approved' || !/^\d+$/.test(String(p.paymentId || ''))) continue;
      if (Date.now() - timestampMs(ride.finalizadaEm || ride.criadaEm) > 30 * 24 * 60 * 60 * 1000) continue;
      try {
        const payment = await mpFetch(`/v1/payments/${p.paymentId}`, { token: sellerToken });
        if (await settleRideDebtFromPayment(rideDoc.ref, payment)) baixas += 1;
      } catch (error) {
        console.error('debt repair payment failed', rideDoc.id, error?.message);
      }
    }
  }
  await flagRef.set({ v1: true, baixas, emMs: Date.now() }, { merge: true });
  return { baixas };
}

app.post('/api/admin/rides/:rideId/payment/sync', assertOwner, async (req, res, next) => {
  try {
    const rideRef = db.collection('corridas').doc(String(req.params.rideId || ''));
    const snap = await rideRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'corrida_nao_encontrada' });
    const ride = snap.data() || {};
    const preferenceId = ride.pagamento?.preferenceId;
    if (!preferenceId) return res.status(400).json({ error: 'sem_preferencia_mercadopago', message: 'Corrida nao possui pagamento Mercado Pago criado.' });

    let payments = [];
    try {
      const searchRes = await mpFetch(`/v1/payments/search?external_reference=${encodeURIComponent(rideRef.id)}`, {
        token: requiredEnv('MP_OWNER_ACCESS_TOKEN')
      });
      payments = Array.isArray(searchRes?.results) ? searchRes.results : [];
    } catch (err) {
      console.warn('payment search failed with owner token', err.message);
    }

    if (!payments.length && ride.motoboyCpf) {
      const driverSnap = await db.collection('motoboys').doc(onlyDigits(ride.motoboyCpf)).get();
      const sellerToken = driverSnap.data()?.mercadoPago?.accessToken;
      if (sellerToken) {
        try {
          const searchRes = await mpFetch(`/v1/payments/search?external_reference=${encodeURIComponent(rideRef.id)}`, {
            token: sellerToken
          });
          payments = Array.isArray(searchRes?.results) ? searchRes.results : [];
        } catch (err) {}
      }
    }

    const approvedPayment = payments.find((p) => p.status === 'approved');
    if (approvedPayment) {
      const totalPago = money(approvedPayment.transaction_amount);
      await rideRef.set({
        pagamento: {
          ...(ride.pagamento || {}),
          ...mpPaymentForm(approvedPayment),
          status: 'approved',
          paymentId: String(approvedPayment.id),
          totalPago,
          statusDetail: approvedPayment.status_detail || null,
          atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
        },
        ...(ride.pagamentoConfirmadoEm ? {} : { pagamentoConfirmadoEm: admin.firestore.FieldValue.serverTimestamp() }),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      if (ride.status === 'finalizada') {
        await markEarningPayment(rideRef.id, ride.motoboyCpf, { ...ride, pagamento: { ...(ride.pagamento || {}), ...mpPaymentForm(approvedPayment), status: 'approved' } });
      }
      const dividaBaixada = await settleRideDebtFromPayment(rideRef, approvedPayment).catch((error) => {
        console.error('debt settle on sync failed', rideRef.id, error?.message);
        return 0;
      });
      adminStateCache = null;
      emitSupportOperationsRefresh();
      return res.json({ ok: true, approved: true, dividaBaixada, payment: approvedPayment });
    }

    const latest = payments[0];
    return res.json({
      ok: true,
      approved: false,
      status: latest ? latest.status : ride.pagamento?.status || 'preference_created',
      message: latest ? `Status no Mercado Pago: ${latest.status}` : 'Nenhum pagamento registrado ainda no Mercado Pago.'
    });
  } catch (error) {
    return next(error);
  }
});

app.get('/api/companies/me', assertCompany, async (req, res) => {
  res.json({ ok: true, company: publicCompany(req.company, req.companyId) });
});

const companyProfileLimiter = rateLimit({ windowMs: 60 * 1000, max: 5, keyGenerator: req => req.companyId,
  message: { error: 'cadastro_limite', message: 'Aguarde um minuto antes de salvar novamente.' } });
app.post('/api/companies/me/profile', assertCompany, assertCompanyApproved, companyProfileLimiter, async (req, res, next) => {
  try {
    const profile = companyProfileUpdate(req.body);
    const changed = Object.keys(profile).some(key => profile[key] !== (req.company[key] || (key === 'telefoneContato' ? req.companyId : '')));
    if (changed) await req.companySnap.ref.set({ ...profile, atualizadaEm: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    res.set('Cache-Control', 'no-store');
    return res.json({ ok: true, changed, company: publicCompany({ ...req.company, ...profile }, req.companyId) });
  } catch (error) {
    if (error.code === 'cadastro_empresa_invalido') return res.status(400).json({ error: error.code, message: error.message });
    return next(error);
  }
});

app.get('/api/companies/me/order-integrations', assertCompany, assertCompanyApproved, async (req, res) => {
  const baseUrl = BACKEND_BASE_URL || `${req.protocol}://${req.get('host')}`;
  const integrations = {};
  for (const platform of CAPTURE_PLATFORMS) {
    const config = companyCaptureConfig(req.company, platform);
    integrations[platform] = {
      ...config,
      secretConfigured: !!captureSecretHash(req.company, platform, config.captureMode),
      ingestUrl: `${baseUrl}/api/integrations/orders/${req.companyId}/${platform}`
    };
  }
  res.json({ ok: true, companyId: req.companyId, integrations });
});

app.post('/api/companies/me/order-integrations/:platform', assertCompany, assertCompanyApproved, async (req, res, next) => {
  try {
    const platform = capturePlatform(req.params.platform);
    if (!platform) return res.status(404).json({ error: 'plataforma_invalida' });
    if (platform === 'ifood') {
      return res.status(409).json({ error: 'ifood_em_breve', message: 'iFood esta visivel no painel, mas a captura ainda nao esta liberada.' });
    }
    const captureMode = captureSource(req.body.captureMode, platform);
    if (platform === 'anotaai' && captureMode !== 'whatsapp') {
      return res.status(400).json({ error: 'modo_captura_invalido' });
    }
    const config = {
      active: req.body.active === true,
      autoDispatch: req.body.autoDispatch === true,
      commissionPercent: Math.max(0, Math.min(100, Number(req.body.commissionPercent || 0))),
      deliveryType: cleanText(req.body.deliveryType || 'Lanche / pizza / pastel / marmita', 80),
      captureMode,
      connected: companyCaptureConfig(req.company, platform).connected,
      updatedAtMs: Date.now()
    };
    if (!isPricedDeliveryType(config.deliveryType)) {
      return res.status(400).json({ error: 'tipo_entrega_sem_preco', message: 'Escolha um tipo de entrega com preco definido.' });
    }
    let secret = '';
    const secretField = captureSecretField(platform, captureMode);
    if (req.body.regenerateSecret === true || !captureSecretHash(req.company, platform, captureMode)) {
      secret = crypto.randomBytes(24).toString('hex');
    }
    const update = {
      captureIntegrations: { [platform]: config },
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    };
    if (secret) update.captureSecretHashes = { [secretField]: hashSecret(secret) };
    await req.companySnap.ref.set(update, { merge: true });
    const baseUrl = BACKEND_BASE_URL || `${req.protocol}://${req.get('host')}`;
    return res.json({
      ok: true,
      config,
      ingestUrl: `${baseUrl}/api/integrations/orders/${req.companyId}/${platform}`,
      captureKey: secret || undefined,
      message: secret
        ? 'Configuracao salva. Guarde a chave agora; ela nao sera mostrada novamente.'
        : 'Configuracao salva.'
    });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/companies/me/order-integrations/anotaai/connect', assertCompany, assertCompanyApproved, async (req, res, next) => {
  try {
    const baseUrl = String(process.env.EVOLUTION_API_URL || '').replace(/\/$/, '');
    const apiKey = String(process.env.EVOLUTION_API_KEY || '').trim();
    if (!baseUrl || !apiKey) {
      return res.status(503).json({ error: 'evolution_nao_configurada', message: 'Configure EVOLUTION_API_URL e EVOLUTION_API_KEY no Render antes de gerar o QR Code.' });
    }
    const instanceName = `nexus-${req.companyId}`.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60);
    const captureKey = crypto.randomBytes(24).toString('hex');
    const headers = { 'content-type': 'application/json', apikey: apiKey };
    let createResponse = await fetch(`${baseUrl}/instance/create`, {
      method: 'POST', headers, body: JSON.stringify({ instanceName, qrcode: true, integration: 'WHATSAPP-BAILEYS' })
    });
    let createData = await createResponse.json().catch(() => ({}));
    if (!createResponse.ok && createResponse.status !== 409 && !/already|exist/i.test(JSON.stringify(createData))) {
      return res.status(502).json({ error: 'evolution_instancia_falhou', message: createData.message || 'Nao consegui criar a conexao do WhatsApp.' });
    }
    const backendBase = BACKEND_BASE_URL || `${req.protocol}://${req.get('host')}`;
    const webhookUrl = `${backendBase}/api/integrations/orders/${req.companyId}/anotaai?captureKey=${captureKey}`;
    await fetch(`${baseUrl}/webhook/set/${encodeURIComponent(instanceName)}`, {
      method: 'POST', headers,
      body: JSON.stringify({ webhook: { enabled: true, url: webhookUrl, webhookByEvents: false, events: ['MESSAGES_UPSERT'] } })
    }).catch(() => null);
    if (!createData.qrcode?.base64 && !createData.base64) {
      const connectResponse = await fetch(`${baseUrl}/instance/connect/${encodeURIComponent(instanceName)}`, { headers: { apikey: apiKey } });
      if (connectResponse.ok) createData = await connectResponse.json().catch(() => createData);
    }
    await req.companySnap.ref.set({
      captureIntegrations: {
        anotaai: {
          ...companyCaptureConfig(req.company, 'anotaai'),
          instanceName,
          connected: false,
          captureMode: 'whatsapp',
          updatedAtMs: Date.now()
        }
      },
      captureSecretHashes: { [captureSecretField('anotaai', 'whatsapp')]: hashSecret(captureKey) },
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    return res.json({
      ok: true,
      instanceName,
      qrCode: createData.qrcode?.base64 || createData.base64 || createData.qrcode?.code || '',
      pairingCode: createData.qrcode?.pairingCode || createData.pairingCode || '',
      message: 'Escaneie o QR Code com o WhatsApp da loja.'
    });
  } catch (error) {
    return next(error);
  }
});

app.get('/api/companies/me/order-integrations/anotaai/status', assertCompany, assertCompanyApproved, async (req, res, next) => {
  try {
    const config = companyCaptureConfig(req.company, 'anotaai');
    const baseUrl = String(process.env.EVOLUTION_API_URL || '').replace(/\/$/, '');
    const apiKey = String(process.env.EVOLUTION_API_KEY || '').trim();
    if (!baseUrl || !apiKey || !config.instanceName) return res.json({ ok: true, connected: false, state: 'disconnected' });
    const response = await fetch(`${baseUrl}/instance/connectionState/${encodeURIComponent(config.instanceName)}`, { headers: { apikey: apiKey } });
    const data = await response.json().catch(() => ({}));
    const state = data.instance?.state || data.state || 'disconnected';
    const connected = state === 'open' || state === 'connected';
    await req.companySnap.ref.set({ captureIntegrations: { anotaai: { connected, updatedAtMs: Date.now() } } }, { merge: true });
    return res.json({ ok: true, connected, state });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/integrations/orders/:companyId/:platform', integrationLimiter, async (req, res, next) => {
  try {
    const companyId = onlyDigits(req.params.companyId);
    const platform = capturePlatform(req.params.platform);
    const companyRef = companyRefFromPhone(companyId);
    if (!companyRef || !platform) return res.status(404).json({ error: 'integracao_nao_encontrada' });
    const companySnap = await companyRef.get();
    if (!companySnap.exists) return res.status(404).json({ error: 'empresa_nao_encontrada' });
    const company = companySnap.data() || {};
    const config = companyCaptureConfig(company, platform);
    const source = captureSource(req.body.source, platform);
    const suppliedKey = String(req.header('x-nexus-capture-key') || req.query.captureKey || '').trim();
    const expectedHash = captureSecretHash(company, platform, source);
    if (!suppliedKey || !expectedHash || !safeEqual(hashSecret(suppliedKey), expectedHash)) {
      return res.status(401).json({ error: 'chave_captura_invalida' });
    }
    if (!config.active) return res.status(409).json({ error: 'integracao_desligada' });
    if (platform === 'beefood' && config.captureMode !== source) {
      return res.status(409).json({ error: 'modo_captura_diferente', message: `A loja esta configurada para captura por ${config.captureMode}.` });
    }
    const evolutionFromMe = req.body.data?.key?.fromMe === true;
    if (platform === 'anotaai' && evolutionFromMe) return res.status(200).json({ ok: true, ignored: true });
    const order = normalizeCapturedOrder(platform, source, req.body);
    const orderRef = captureOrderRef(companyId, order);
    const amounts = capturedOrderAmounts(order, config);
    let duplicated = false;
    await db.runTransaction(async (tx) => {
      const existing = await tx.get(orderRef);
      if (existing.exists) {
        duplicated = true;
        return;
      }
      tx.create(orderRef, {
        ...order,
        ...amounts,
        fingerprint: orderRef.id,
        missing: capturedOrderMissing(order),
        status: 'revisar',
        autoDispatchRequested: config.autoDispatch,
        criadoEm: admin.firestore.FieldValue.serverTimestamp(),
        atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
      });
    });
    if (duplicated) return res.status(200).json({ ok: true, duplicated: true, capturedOrderId: orderRef.id });

    let dispatch = null;
    if (config.autoDispatch && !capturedOrderMissing(order).length) {
      try {
        dispatch = await dispatchCapturedOrder(companyId, company, orderRef, order, config);
      } catch (error) {
        await orderRef.set({
          status: 'revisar',
          reviewReason: cleanText(error.message || 'Falha no envio automatico.', 500),
          atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
      }
    }
    return res.status(dispatch?.deliveryId ? 201 : 202).json({ ok: true, capturedOrderId: orderRef.id, order, amounts, dispatch });
  } catch (error) {
    return next(error);
  }
});

// Situacao da entrega de um pedido enviado por integracao (usado pelo SeuComercioAqui para avancar o pedido).
app.get('/api/integrations/orders/:companyId/:platform/status', integrationLimiter, async (req, res, next) => {
  try {
    const companyId = onlyDigits(req.params.companyId);
    const platform = capturePlatform(req.params.platform);
    const companyRef = companyRefFromPhone(companyId);
    if (!companyRef || !platform) return res.status(404).json({ error: 'integracao_nao_encontrada' });
    const companySnap = await companyRef.get();
    if (!companySnap.exists) return res.status(404).json({ error: 'empresa_nao_encontrada' });
    const company = companySnap.data() || {};
    const suppliedKey = String(req.header('x-nexus-capture-key') || '').trim();
    const expectedHash = captureSecretHash(company, platform, captureSource('', platform));
    if (!suppliedKey || !expectedHash || !safeEqual(hashSecret(suppliedKey), expectedHash)) {
      return res.status(401).json({ error: 'chave_captura_invalida' });
    }
    const externalId = cleanText(req.query.externalId || '', 100);
    if (!externalId) return res.status(400).json({ error: 'pedido_obrigatorio' });
    const config = companyCaptureConfig(company, platform);
    const balance = companyBalance(company);
    const orderSnap = await captureOrderRef(companyId, { platform, externalId }).get();
    if (!orderSnap.exists) {
      return res.status(404).json({ error: 'pedido_nao_encontrado', active: config.active, autoDispatch: config.autoDispatch, saldoDisponivel: Number(balance.disponivel || 0) });
    }
    const saved = orderSnap.data() || {};
    const deliveryId = saved.deliveryId || saved.entregaId || '';
    let delivery = null;
    if (deliveryId) {
      const deliverySnap = await db.collection('entregas').doc(deliveryId).get();
      if (deliverySnap.exists && deliverySnap.data().empresaId === companyId) delivery = deliverySnap.data();
    }
    res.set('Cache-Control', 'no-store');
    return res.json({
      ok: true,
      capturedStatus: saved.status || '',
      reviewReason: cleanText(saved.reviewReason || '', 300),
      deliveryId,
      deliveryStatus: delivery?.status || '',
      motoboy: cleanText(delivery?.motoboy || '', 100),
      valor: Number(delivery?.valor || 0),
      trackingUrl: delivery ? `${BACKEND_BASE_URL}/entrega/${encodeURIComponent(deliveryId)}` : '',
      saldoDisponivel: Number(balance.disponivel || 0)
    });
  } catch (error) {
    return next(error);
  }
});

app.get('/api/companies/me/captured-orders', assertCompany, assertCompanyApproved, async (req, res, next) => {
  try {
    const snapshot = await req.companySnap.ref.collection('pedidosCapturados').limit(80).get();
    const orders = snapshot.docs
      .map((docSnap) => serializeFirestore({ id: docSnap.id, ...docSnap.data() }))
      .sort((a, b) => Number(b.receivedAtMs || 0) - Number(a.receivedAtMs || 0));
    return res.json({ ok: true, orders });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/companies/me/captured-orders/:orderId/dispatch', assertCompany, assertCompanyApproved, createRideLimiter, async (req, res, next) => {
  const orderRef = req.companySnap.ref.collection('pedidosCapturados').doc(String(req.params.orderId || ''));
  try {
    const snapshot = await orderRef.get();
    if (!snapshot.exists) return res.status(404).json({ error: 'pedido_capturado_nao_encontrado' });
    if (snapshot.data().status === 'ignorado') return res.status(409).json({ error: 'pedido_ignorado' });
    const saved = snapshot.data() || {};
    const order = normalizeCapturedOrder(saved.platform, saved.source, { ...saved, ...req.body });
    order.receivedAtMs = Number(saved.receivedAtMs || Date.now());
    const config = companyCaptureConfig(req.company, saved.platform);
    await orderRef.set({ ...order, ...capturedOrderAmounts(order, config), missing: capturedOrderMissing(order), atualizadoEm: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    const dispatch = await dispatchCapturedOrder(req.companyId, req.company, orderRef, order, config);
    return res.json({ ok: true, dispatch });
  } catch (error) {
    await orderRef.set({ status: 'revisar', reviewReason: cleanText(error.message, 500), atualizadoEm: admin.firestore.FieldValue.serverTimestamp() }, { merge: true }).catch(() => null);
    return next(error);
  }
});

app.post('/api/companies/me/captured-orders/:orderId/dismiss', assertCompany, assertCompanyApproved, async (req, res, next) => {
  try {
    const orderRef = req.companySnap.ref.collection('pedidosCapturados').doc(String(req.params.orderId || ''));
    const snapshot = await orderRef.get();
    if (!snapshot.exists) return res.status(404).json({ error: 'pedido_capturado_nao_encontrado' });
    if (snapshot.data().deliveryId) return res.status(409).json({ error: 'pedido_ja_enviado' });
    await orderRef.set({ status: 'ignorado', ignoradoEm: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

app.get('/api/companies/me/message-integration', assertCompany, assertCompanyApproved, async (req, res) => {
  const baseUrl = BACKEND_BASE_URL || `${req.protocol}://${req.get('host')}`;
  res.json({
    ok: true,
    active: !!req.company.pedidosMensagemAtivos,
    commissionPercent: Number(req.company.pedidosMensagemTaxaPercentual || 0),
    groupJid: req.company.pedidosMensagemGrupoJid || '',
    webhookConfigured: !!req.company.pedidosMensagemWebhookSecretHash,
    webhookUrl: `${baseUrl}/api/integrations/message-orders/${req.companyId}`
  });
});

app.post('/api/companies/me/message-integration', assertCompany, assertCompanyApproved, async (req, res, next) => {
  try {
    const active = req.body.active === true;
    const commissionPercent = Math.max(0, Math.min(100, Number(req.body.commissionPercent || 0)));
    const groupJidRaw = String(req.body.groupJid || '').trim();
    const groupJid = groupJidRaw && !groupJidRaw.includes('@') ? `${onlyDigits(groupJidRaw)}@g.us` : groupJidRaw;
    if (groupJid && !/^\d{5,30}(?:-\d{5,30})?@g\.us$/.test(groupJid)) {
      return res.status(400).json({ error: 'grupo_whatsapp_invalido', message: 'Informe o ID do grupo do WhatsApp no formato numero@g.us.' });
    }
    if (active && (!groupJid || commissionPercent < 0 || commissionPercent > 100)) {
      return res.status(400).json({ error: 'configuracao_incompleta', message: 'Informe o grupo e uma taxa valida antes de ligar.' });
    }

    let webhookSecret = '';
    const regenerate = req.body.regenerateSecret === true;
    if (regenerate || !req.company.pedidosMensagemWebhookSecretHash) {
      webhookSecret = crypto.randomBytes(24).toString('hex');
    }
    const update = {
      pedidosMensagemAtivos: active,
      pedidosMensagemTaxaPercentual: commissionPercent,
      pedidosMensagemGrupoJid: groupJid,
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    };
    if (webhookSecret) update.pedidosMensagemWebhookSecretHash = hashSecret(webhookSecret);
    await req.companySnap.ref.set(update, { merge: true });
    const baseUrl = BACKEND_BASE_URL || `${req.protocol}://${req.get('host')}`;
    return res.json({
      ok: true,
      active,
      commissionPercent,
      groupJid,
      webhookUrl: `${baseUrl}/api/integrations/message-orders/${req.companyId}`,
      webhookSecret: webhookSecret || undefined,
      message: webhookSecret
        ? 'Integracao salva. Guarde a chave agora; ela nao sera exibida novamente.'
        : 'Integracao salva.'
    });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/companies/me/message-order/test', assertCompany, assertCompanyApproved, async (req, res, next) => {
  try {
    const order = parseMessageOrder(incomingOrderText(req.body));
    if (!order.valid) {
      return res.status(422).json({ error: 'pedido_nao_reconhecido', message: `Nao encontrei: ${order.missing.join(', ')}.`, order });
    }
    const amounts = orderAmounts(order.total, req.company.pedidosMensagemTaxaPercentual);
    const message = formatMessageOrder(order, amounts, req.company.empresa || 'Empresa');
    const delivery = req.body.send === true
      ? await sendEvolutionGroupMessage(req.company.pedidosMensagemGrupoJid, message)
      : { sent: false, reason: 'somente_teste' };
    return res.json({ ok: true, order, amounts, message, delivery });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/integrations/message-orders/:companyId', integrationLimiter, async (req, res, next) => {
  try {
    const companyId = onlyDigits(req.params.companyId);
    if (companyId.length < 10) return res.status(404).json({ error: 'empresa_nao_encontrada' });
    const companyRef = db.collection('empresas').doc(companyId);
    const companySnap = await companyRef.get();
    if (!companySnap.exists) return res.status(404).json({ error: 'empresa_nao_encontrada' });
    const company = companySnap.data() || {};
    const suppliedSecret = String(req.header('x-motoja-webhook-secret') || '').trim();
    if (!company.pedidosMensagemWebhookSecretHash || !safeEqual(hashSecret(suppliedSecret), company.pedidosMensagemWebhookSecretHash)) {
      return res.status(401).json({ error: 'webhook_nao_autorizado' });
    }
    if (!company.pedidosMensagemAtivos) return res.status(409).json({ error: 'integracao_desligada' });

    const rawText = incomingOrderText(req.body);
    const order = parseMessageOrder(rawText);
    if (!order.valid) {
      return res.status(422).json({ error: 'pedido_nao_reconhecido', message: `Nao encontrei: ${order.missing.join(', ')}.`, order });
    }
    const fingerprint = crypto.createHash('sha256').update(`${companyId}:${normalizeText(rawText)}`).digest('hex');
    const orderRef = companyRef.collection('pedidosMensagem').doc(fingerprint);
    const amounts = orderAmounts(order.total, company.pedidosMensagemTaxaPercentual);
    const message = formatMessageOrder(order, amounts, company.empresa || 'Empresa');
    let duplicated = false;
    await db.runTransaction(async (tx) => {
      const existing = await tx.get(orderRef);
      if (existing.exists) {
        if (existing.data()?.status === 'envio_falhou' || existing.data()?.status === 'aguardando_configuracao_whatsapp') {
          tx.set(orderRef, {
            status: 'processando',
            novaTentativaEm: admin.firestore.FieldValue.serverTimestamp()
          }, { merge: true });
        } else {
          duplicated = true;
        }
        return;
      }
      tx.create(orderRef, {
        status: 'processando',
        fingerprint,
        criadoEm: admin.firestore.FieldValue.serverTimestamp()
      });
    });
    if (duplicated) return res.status(200).json({ ok: true, duplicated: true, orderId: orderRef.id });

    let delivery;
    try {
      delivery = await sendEvolutionGroupMessage(company.pedidosMensagemGrupoJid, message);
    } catch (error) {
      await orderRef.set({
        status: 'envio_falhou',
        ultimoErro: cleanText(error.message || error.code || 'envio_falhou', 500),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      throw error;
    }
    await orderRef.set({
      ...order,
      rawText: order.rawText.slice(0, 12000),
      ...amounts,
      formattedMessage: message,
      whatsappSent: delivery.sent,
      whatsappMessageId: delivery.id || '',
      whatsappReason: delivery.reason || '',
      status: delivery.sent ? 'enviado' : 'aguardando_configuracao_whatsapp',
      criadoEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    return res.status(201).json({ ok: true, orderId: orderRef.id, order, amounts, delivery });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/companies/me/payment-mode', assertCompany, assertCompanyApproved, async (req, res, next) => {
  try {
    const modo = req.body.modo === 'mercadopago' ? 'mercadopago' : 'pix_manual';
    await req.companySnap.ref.set({
      pagamentoModo: modo,
      pagamentoModoAtualizadoEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    return res.json({
      ok: true,
      pagamentoModo: modo,
      message: modo === 'mercadopago'
        ? 'Modo Mercado Pago ativado. Depositos pagos pelo checkout entram automaticamente quando aprovados.'
        : 'Modo manual ativado. Depositos continuam por Pix e comprovante.'
    });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/companies/me/integration', assertCompany, assertCompanyApproved, async (req, res, next) => {
  try {
    const nome = String(req.body.nome || '').slice(0, 80).trim();
    let token = String(req.body.token || '').trim();
    let codigoLoja = cleanText(req.body.codigoLoja || req.body.storeCode || '', 40);
    const tipoEntrega = cleanText(req.body.tipoEntrega || req.body.integrationDeliveryType || '', 80);
    const tokenLines = token.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (!codigoLoja && tokenLines.length > 1 && /^\d{3,}$/.test(tokenLines[0])) {
      codigoLoja = tokenLines[0];
      token = tokenLines.slice(1).join('');
    }
    const hasAtivo = Object.prototype.hasOwnProperty.call(req.body || {}, 'ativo');
    const ativo = hasAtivo ? !!req.body.ativo : !!token;
    const encryptedToken = token ? encryptSecret(token) : '';
    const tokenJaSalvo = !!req.company.integracaoTokenEncrypted;

    const balance = companyBalance(req.company || {});
    if (ativo && balance.disponivel < MIN_INTEGRATION_BALANCE) {
      return res.status(400).json({
        error: 'saldo_insuficiente',
        message: `Saldo insuficiente (R$ ${balance.disponivel.toFixed(2).replace('.', ',')}). Para ativar o modo automatico e necessario ter no minimo R$ 6,50 de saldo disponivel. Adicione saldo no Financeiro primeiro.`
      });
    }

    if (ativo && !tipoEntrega && !req.company.integracaoTipoEntrega) {
      return res.status(400).json({
        error: 'integration_delivery_type_required',
        message: 'Selecione o tipo de entrega antes de ligar o automatico.'
      });
    }

    if (ativo && !encryptedToken && !tokenJaSalvo) {
      return res.status(400).json({
        error: 'integration_token_required',
        message: 'Cole a chave/API da empresa e salve antes de ligar o modo automatico.'
      });
    }

    const update = {
      integracaoNome: nome || 'Painel de integracao',
      integracaoCodigoLoja: codigoLoja || req.company.integracaoCodigoLoja || '',
      integracaoTipoEntrega: tipoEntrega || req.company.integracaoTipoEntrega || '',
      integracaoAtiva: ativo,
      integracaoProtegida: !!(encryptedToken || tokenJaSalvo),
      integracaoAtualizadaEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    };

    if (encryptedToken) {
      update.integracaoTokenHash = hashSecret(token);
      update.integracaoTokenEncrypted = encryptedToken;
    }

    await req.companySnap.ref.set(update, { merge: true });

    // Refresh in-memory cache when integration settings change
    if (ativo && balance.disponivel >= MIN_INTEGRATION_BALANCE) {
      // Use encryptedToken if a new one was provided, otherwise try existing
      const tokenToDecrypt = encryptedToken || req.company.integracaoTokenEncrypted || '';
      const apiKey = decryptSecretSafe(tokenToDecrypt);
      if (apiKey) {
        cardapioWebActiveCompanies.set(req.companyId, {
          apiKey,
          storeCode: req.body.codigoLoja || req.company.integracaoCodigoLoja || '',
          tipoEntrega: req.body.tipoEntrega || req.company.integracaoTipoEntrega || 'Lanche / pizza / pastel / marmita',
          empresa: req.company.empresa || '',
          retirada: req.company.retirada || '',
          cidade: req.company.cidade || 'Conchal',
          companyData: req.company
        });
        if (!cardapioWebSeenOrders.has(req.companyId)) cardapioWebSeenOrders.set(req.companyId, new Set());
        if (!cardapioWebPendingOrders.has(req.companyId)) cardapioWebPendingOrders.set(req.companyId, new Map());
      }
    } else {
      cardapioWebActiveCompanies.delete(req.companyId);
    }

    res.json({ ok: true, integracaoAtiva: ativo, integracaoProtegida: !!(encryptedToken || tokenJaSalvo), integracaoTipoEntrega: tipoEntrega || req.company.integracaoTipoEntrega || '' });
  } catch (error) {
    next(error);
  }
});

function cardapioWebBaseUrl() {
  return String(process.env.CARDAPIOWEB_API_BASE_URL || 'https://integracao.cardapioweb.com/api/partner/v1').replace(/\/$/, '');
}

async function notifyCarDriversAboutRide(rideId, ride) {
  const profiles = await db.collection('carroMotoristas')
    .where('status', '==', 'aprovado')
    .select('online')
    .get();
  const onlineCpfs = profiles.docs
    .filter((doc) => doc.data()?.online === true)
    .map((doc) => doc.id)
    .slice(0, 500);
  const drivers = await Promise.all(onlineCpfs.map((cpf) => db.collection('motoboys').doc(cpf).get()));
  const tokens = [];

  drivers.forEach((doc) => {
    if (!doc.exists) return;
    const data = doc.data() || {};
    if (String(data.status || '') !== 'ativo') return;
    const saved = data.fcmTokens || {};
    Object.entries(saved).forEach(([token, info]) => {
      if (info?.ativo !== false) tokens.push(token);
    });
  });

  if (!tokens.length) return { sent: 0, failed: 0 };
  const response = await admin.messaging().sendEachForMulticast({
    tokens: [...new Set(tokens)].slice(0, 500),
    notification: {
      title: 'Nova corrida Nexus CarroJa',
      body: `${ride.cidadeOperacao || 'Nova chamada'} - ${money(ride.valor).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}`
    },
    webpush: {
      headers: { Urgency: 'high' },
      fcmOptions: { link: appUrl('/motoboy.html?aba=carros') },
      notification: {
        icon: appUrl('/nexus-motoja-icon-192.png'),
        badge: appUrl('/nexus-motoja-icon-192.png'),
        tag: `carroja_${rideId}`,
        renotify: true,
        requireInteraction: true,
        vibrate: [220, 90, 220, 90, 320]
      }
    },
    data: { rideId, tipo: 'nova_corrida_carro' }
  });
  return { sent: response.successCount, failed: response.failureCount };
}

function rideTrackingHtml(rideId, item = {}, nonce = '') {
  const safeRideId = String(rideId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 120);
  const name = escapeHtml(cleanText(item.motoboy || 'Motoboy Nexus MotoJa', 80));
  const photo = validDriverPhoto(item.motoboyFoto) || '';
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1"><title>Nexus MotoJa - Acompanhamento ao Vivo</title><link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"><style>
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
body{margin:0;min-height:100vh;background:#090911;color:#fff;font-family:system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;padding:14px}
.tracker-card{width:min(100%,540px);margin:0 auto;padding:18px;border-radius:20px;background:#12131d;border:1px solid rgba(255,154,0,.3);box-shadow:0 24px 60px rgba(0,0,0,.5)}
.driver-header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-bottom:14px;border-bottom:1px solid rgba(255,255,255,.08)}
.driver-info{display:flex;align-items:center;gap:12px}
.driver-img,.driver-empty{width:62px;height:62px;border-radius:50%;object-fit:cover;border:3px solid #ff9a00;background:#1b1b27;flex-shrink:0}
.driver-empty{display:grid;place-items:center;color:#ff9a00;font-size:20px;font-weight:900}
.badge-app{color:#ff9a00;font-size:11px;font-weight:900;letter-spacing:1px;text-transform:uppercase}
.driver-name{font-size:19px;font-weight:900;margin:2px 0 3px;color:#fff;line-height:1.2}
.driver-sub{font-size:12px;color:#94a3b8}
.btn-whatsapp-driver{display:inline-flex;align-items:center;gap:6px;padding:8px 14px;border-radius:999px;background:#25d366;color:#090911;text-decoration:none;font-weight:900;font-size:12px;box-shadow:0 4px 14px rgba(37,211,102,.35);transition:transform .2s}
.btn-whatsapp-driver:active{transform:scale(.96)}
.status-banner{margin:14px 0 10px;padding:12px 14px;border-radius:14px;background:rgba(255,154,0,.12);border:1px solid rgba(255,154,0,.35);display:flex;align-items:center;justify-content:space-between;gap:10px}
.status-title{font-size:13px;font-weight:800;color:#ff9a00}
.pulse-dot{width:8px;height:8px;border-radius:50%;background:#25d366;box-shadow:0 0 10px #25d366;animation:blinkDot 1.2s infinite ease-in-out;display:inline-block}
@keyframes blinkDot{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.3;transform:scale(.8)}}
.alert-chegando{display:none;margin:12px 0;padding:14px;border-radius:14px;background:linear-gradient(135deg,rgba(16,185,129,.24),rgba(5,150,105,.18));border:1.5px solid #10b981;text-align:center;animation:alertGlow 1.5s infinite alternate}
@keyframes alertGlow{from{box-shadow:0 0 10px rgba(16,185,129,.25)}to{box-shadow:0 0 25px rgba(16,185,129,.55)}}
.hud-grid{display:none;grid-template-columns:1fr 1fr 1fr;gap:8px;margin-bottom:12px}
.hud-item{background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.07);border-radius:12px;padding:9px 6px;text-align:center}
.hud-label{font-size:10px;text-transform:uppercase;font-weight:800;color:#94a3b8;letter-spacing:.5px}
.hud-val{font-size:17px;font-weight:900;color:#fff;margin-top:2px}
.hud-val.highlight{color:#ff9a00}
.map-wrap{position:relative;width:100%;height:340px;border-radius:16px;overflow:hidden;background:#10111a;border:1px solid rgba(255,154,0,.28);margin:10px 0}
.map-container{width:100%;height:100%}
.btn-recenter{position:absolute;bottom:14px;right:14px;z-index:999;background:rgba(18,19,29,.88);backdrop-filter:blur(8px);border:1px solid rgba(255,154,0,.5);color:#ff9a00;padding:8px 14px;border-radius:999px;font-size:12px;font-weight:800;cursor:pointer;display:flex;align-items:center;gap:6px;box-shadow:0 6px 18px rgba(0,0,0,.4)}
.footer-updated{font-size:12px;color:#64748b;text-align:center;margin-top:10px}
.leaflet-container{font-family:inherit;background:#10111a!important}
.leaflet-tile{filter:invert(1) hue-rotate(172deg) brightness(1.05) contrast(.96) saturate(1.35)!important}
.marker-moto{display:grid;place-items:center;width:44px;height:44px;border-radius:50%;background:#181824;border:3px solid #ff9a00;box-shadow:0 6px 20px rgba(255,154,0,.7);font-size:22px}
.marker-pickup{position:relative;display:grid;place-items:center;width:38px;height:38px;border-radius:50%;background:#059669;border:3px solid #fff;box-shadow:0 4px 18px rgba(16,185,129,.7);font-size:19px}
.marker-pickup::after{content:'';position:absolute;inset:-8px;border-radius:50%;border:2px solid #10b981;animation:pulseBeacon 2s infinite ease-out;pointer-events:none}
@keyframes pulseBeacon{0%{transform:scale(.8);opacity:.9}100%{transform:scale(2.2);opacity:0}}
.marker-dest{display:grid;place-items:center;width:34px;height:34px;border-radius:50%;background:#7c3aed;border:2px solid #fff;box-shadow:0 4px 14px rgba(124,58,237,.6);font-size:16px}
</style></head><body><main class="tracker-card">
<header class="driver-header">
<div class="driver-info">
${photo ? `<img src="${escapeHtml(photo)}" class="driver-img" alt="Foto do motoboy">` : '<div class="driver-empty">MJ</div>'}
<div><div class="badge-app">Nexus MotoJa Conchal</div><div class="driver-name">${name}</div><div class="driver-sub" id="driver-sub">Seu motoboy nesta corrida</div></div>
</div>
<div id="driver-contact-box"></div>
</header>
<div id="status-banner" class="status-banner">
<div class="status-title" id="status-txt">Aguardando o motoboy iniciar o GPS...</div>
<span class="pulse-dot" id="live-dot" style="display:none"></span>
</div>
<div id="alert-chegando" class="alert-chegando">
<strong style="color:#34d399;font-size:15px">🚨 SEU MOTOBOY ESTA CHEGANDO!</strong><br>
<span style="font-size:13px;color:#e2e8f0">Por favor, dirija-se ao local de embarque.</span>
</div>
<div id="hud-grid" class="hud-grid">
<div class="hud-item"><div class="hud-label">Tempo est.</div><div class="hud-val highlight" id="hud-eta">-- min</div></div>
<div class="hud-item"><div class="hud-label">Distancia</div><div class="hud-val" id="hud-dist">-- km</div></div>
<div class="hud-item"><div class="hud-label">Velocidade</div><div class="hud-val" id="hud-speed">-- km/h</div></div>
</div>
<div class="map-wrap">
<div id="map" class="map-container" aria-label="Localizacao do motoboy"></div>
<button type="button" id="btn-recenter" class="btn-recenter" style="display:none">🎯 Enquadrar</button>
</div>
<div id="endereco-resumo" style="font-size:12px;color:#94a3b8;margin:8px 0;line-height:1.4"></div>
<div id="footer-updated" class="footer-updated">Esta pagina atualiza automaticamente.</div>
</main>
<script nonce="${escapeHtml(nonce)}" src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<script nonce="${escapeHtml(nonce)}">
const rideId = ${JSON.stringify(safeRideId)};
let map = null, driverMarker = null, pickupMarker = null, destMarker = null;
let routeGlow = null, routeLine = null;
let lastMotoboyPos = null, lastPickupPos = null, lastRoutePos = null;
let hasAutoFitOnce = false, refreshTimer = null;
const statusTxt = document.getElementById('status-txt');
const liveDot = document.getElementById('live-dot');
const alertChegando = document.getElementById('alert-chegando');
const hudGrid = document.getElementById('hud-grid');
const hudEta = document.getElementById('hud-eta');
const hudDist = document.getElementById('hud-dist');
const hudSpeed = document.getElementById('hud-speed');
const footerUpdated = document.getElementById('footer-updated');
const btnRecenter = document.getElementById('btn-recenter');
const driverContactBox = document.getElementById('driver-contact-box');
const enderecoResumo = document.getElementById('endereco-resumo');

function calcDistMeters(lat1, lon1, lat2, lon2) {
  const R = 6371e3;
  const phi1 = lat1 * Math.PI / 180, phi2 = lat2 * Math.PI / 180;
  const dPhi = (lat2 - lat1) * Math.PI / 180, dLambda = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dPhi/2)**2 + Math.cos(phi1)*Math.cos(phi2)*(Math.sin(dLambda/2)**2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function calcBearing(p1, p2) {
  if (!p1 || !p2) return 0;
  const dLon = (p2[1] - p1[1]) * Math.PI / 180;
  const lat1 = p1[0] * Math.PI / 180, lat2 = p2[0] * Math.PI / 180;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

function ensureMap(centerLat, centerLon) {
  if (map || !window.L) return;
  const mapEl = document.getElementById('map');
  map = L.map(mapEl, { zoomControl: false }).setView([centerLat, centerLon], 16);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap' }).addTo(map);
  L.control.zoom({ position: 'bottomleft' }).addTo(map);
  new ResizeObserver(() => map && map.invalidateSize({ pan: false })).observe(mapEl);
  btnRecenter.style.display = 'flex';
  btnRecenter.onclick = () => fitMapBounds(true);
}

function fitMapBounds(force = false) {
  if (!map) return;
  const points = [];
  if (driverMarker) points.push(driverMarker.getLatLng());
  if (pickupMarker) points.push(pickupMarker.getLatLng());
  if (points.length >= 2) {
    const bounds = L.latLngBounds(points);
    map.fitBounds(bounds, { padding: [40, 40], maxZoom: 17, animate: true });
  } else if (points.length === 1 && force) {
    map.setView(points[0], 16, { animate: true });
  }
}

async function updateRoute(driverLat, driverLon, pickupLat, pickupLon) {
  if (!map || !window.L) return;
  if (lastRoutePos && calcDistMeters(driverLat, driverLon, lastRoutePos[0], lastRoutePos[1]) < 28) return;
  lastRoutePos = [driverLat, driverLon];
  try {
    const res = await fetch('/api/maps/route', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ points: [{ lat: driverLat, lon: driverLon }, { lat: pickupLat, lon: pickupLon }] })
    });
    const d = await res.json().catch(() => ({}));
    if (res.ok && Array.isArray(d.geometry) && d.geometry.length > 1) {
      if (routeGlow) map.removeLayer(routeGlow);
      if (routeLine) map.removeLayer(routeLine);
      routeGlow = L.polyline(d.geometry, { color: '#ff9a00', weight: 8, opacity: 0.35, lineCap: 'round', lineJoin: 'round' }).addTo(map);
      routeLine = L.polyline(d.geometry, { color: '#ff6b00', weight: 4.5, opacity: 0.95, lineCap: 'round', lineJoin: 'round' }).addTo(map);
      if (!hasAutoFitOnce) {
        fitMapBounds();
        hasAutoFitOnce = true;
      }
      return;
    }
  } catch (_) {}
  if (!routeLine) {
    routeLine = L.polyline([[driverLat, driverLon], [pickupLat, pickupLon]], { color: '#ff6b00', weight: 3.5, dashArray: '6 8', opacity: 0.8 }).addTo(map);
  } else {
    routeLine.setLatLngs([[driverLat, driverLon], [pickupLat, pickupLon]]);
  }
}

async function refresh() {
  try {
    const res = await fetch('/api/rides/' + encodeURIComponent(rideId) + '/status', { cache: 'no-store' });
    const d = await res.json().catch(() => ({}));
    if (res.status === 403) {
      statusTxt.textContent = 'Este link antigo nao mostra mais o GPS. Abra o app MotoJa para acompanhar sua corrida.';
      clearInterval(refreshTimer);
      return;
    }
    if (!res.ok) return;

    if (d.status === 'finalizada') {
      statusTxt.textContent = 'Corrida finalizada. Obrigado por viajar com MotoJa!';
      statusTxt.style.color = '#34d399';
      liveDot.style.display = 'none';
      alertChegando.style.display = 'none';
      hudGrid.style.display = 'none';
      return;
    }
    if (d.status === 'cancelada') {
      statusTxt.textContent = 'Esta corrida foi cancelada.';
      statusTxt.style.color = '#f87171';
      liveDot.style.display = 'none';
      alertChegando.style.display = 'none';
      hudGrid.style.display = 'none';
      return;
    }

    if (d.motoboyTelefone && !driverContactBox.hasChildNodes()) {
      const waLink = 'https://wa.me/55' + d.motoboyTelefone + '?text=' + encodeURIComponent('Ola! Estou acompanhando sua localizacao na corrida MotoJa.');
      driverContactBox.innerHTML = '<a href="' + waLink + '" target="_blank" class="btn-whatsapp-driver">💬 WhatsApp</a>';
    }

    if (d.origem || d.destino) {
      enderecoResumo.innerHTML = (d.origem ? '<strong>Embarque:</strong> ' + d.origem : '') + (d.destino ? '<br><strong>Destino:</strong> ' + d.destino : '');
    }

    const p = d.motoboyLocalizacao;
    const driverLat = Number(p?.latitude), driverLon = Number(p?.longitude);
    const pickupLat = Number(d.origemLat), pickupLon = Number(d.origemLon);
    const destLat = Number(d.destinoLat), destLon = Number(d.destinoLon);

    if (Number.isFinite(driverLat) && Number.isFinite(driverLon)) {
      ensureMap(driverLat, driverLon);
      liveDot.style.display = 'inline-block';

      let rotation = Number.isFinite(Number(p.heading)) ? Number(p.heading) : 0;
      if (!p.heading && lastMotoboyPos) {
        rotation = calcBearing(lastMotoboyPos, [driverLat, driverLon]);
      }
      lastMotoboyPos = [driverLat, driverLon];

      const driverIcon = L.divIcon({
        className: '',
        html: '<div class="marker-moto" style="transform:rotate(' + Math.round(rotation) + 'deg);transition:transform .3s ease">🏍️</div>',
        iconSize: [44, 44],
        iconAnchor: [22, 22]
      });

      if (!driverMarker) {
        driverMarker = L.marker([driverLat, driverLon], { icon: driverIcon, zIndexOffset: 1000 }).addTo(map).bindPopup('<b>Motoboy: ' + (d.motoboy || 'MotoJa') + '</b>');
      } else {
        driverMarker.setLatLng([driverLat, driverLon]);
        driverMarker.setIcon(driverIcon);
      }

      if (Number.isFinite(pickupLat) && Number.isFinite(pickupLon) && Math.abs(pickupLat) > 0.1) {
        if (!pickupMarker) {
          const pickupIcon = L.divIcon({
            className: '',
            html: '<div class="marker-pickup">🏠</div>',
            iconSize: [38, 38],
            iconAnchor: [19, 19]
          });
          pickupMarker = L.marker([pickupLat, pickupLon], { icon: pickupIcon, zIndexOffset: 500 }).addTo(map).bindPopup('<b>Local de Embarque (Voce)</b>');
        } else {
          pickupMarker.setLatLng([pickupLat, pickupLon]);
        }
        updateRoute(driverLat, driverLon, pickupLat, pickupLon);

        const distMeters = Math.round(calcDistMeters(driverLat, driverLon, pickupLat, pickupLon));
        hudGrid.style.display = 'grid';
        hudDist.textContent = distMeters < 1000 ? distMeters + ' m' : (distMeters / 1000).toFixed(1).replace('.', ',') + ' km';
        const speedKmh = p.speed ? Math.round(p.speed * 3.6) : (distMeters > 500 ? 30 : 20);
        hudSpeed.textContent = p.speed ? Math.round(p.speed * 3.6) + ' km/h' : 'Em desloc.';
        const etaMinutes = Math.max(1, Math.round((distMeters / 1000) / (Math.max(15, speedKmh) / 60)));
        hudEta.textContent = '~' + etaMinutes + ' min';

        if (distMeters <= 160) {
          alertChegando.style.display = 'block';
          statusTxt.textContent = 'Motoboy chegando ao local de embarque!';
        } else {
          alertChegando.style.display = 'none';
          statusTxt.textContent = 'Motoboy a caminho do embarque (' + hudDist.textContent + ')';
        }
      } else {
        hudGrid.style.display = 'none';
        alertChegando.style.display = 'none';
        statusTxt.textContent = 'Motoboy a caminho - localizacao ao vivo';
      }

      if (Number.isFinite(destLat) && Number.isFinite(destLon) && Math.abs(destLat) > 0.1 && !destMarker) {
        const destIcon = L.divIcon({
          className: '',
          html: '<div class="marker-dest">🏁</div>',
          iconSize: [34, 34],
          iconAnchor: [17, 17]
        });
        destMarker = L.marker([destLat, destLon], { icon: destIcon }).addTo(map).bindPopup('<b>Destino Final:</b><br>' + (d.destino || ''));
      }

      if (!hasAutoFitOnce) {
        fitMapBounds();
        hasAutoFitOnce = true;
      }

      const age = Math.max(0, Math.round((Date.now() - Number(p.serverTimestampMs || Date.now())) / 1000));
      footerUpdated.textContent = age < 10 ? 'GPS conectado em tempo real (agora)' : 'Ultimo sinal recebido ha ' + age + ' segundos';
    } else {
      statusTxt.textContent = d.clienteAvisado ? 'GPS iniciado. Aguardando primeira posicao...' : 'Aguardando o motoboy iniciar o GPS...';
      liveDot.style.display = 'none';
      hudGrid.style.display = 'none';
      alertChegando.style.display = 'none';
    }
  } catch (_) {
    footerUpdated.textContent = 'Reconectando ao servidor...';
  }
}

refresh();
refreshTimer = setInterval(refresh, 4000);
</script></body></html>`;
}

function cardapioWebHeaders(apiKey, storeCode = '') {
  const headers = {
    accept: 'application/json',
    'X-API-KEY': apiKey
  };
  if (storeCode) {
    headers['X-PARTNER-KEY'] = storeCode;
    headers['X-STORE-CODE'] = storeCode;
  }
  return headers;
}

function joinAddress(parts = []) {
  return parts.map((item) => cleanText(item, 120)).filter(Boolean).join(', ');
}

function pickFirst(...values) {
  return values.find((value) => String(value || '').trim()) || '';
}

const CARDAPIO_WEB_NEW_ORDER_STATUSES = new Set([
  'waiting_confirmation',
  'pending_confirmation',
  'awaiting_confirmation',
  'pending',
  'new',
  'novo',
  'pendente'
]);

function cardapioWebOrderStatus(order = {}) {
  return normalizeText(pickFirst(
    order.status,
    order.order_status,
    order.orderStatus,
    order.state
  )).replace(/[\s-]+/g, '_');
}

function isNewCardapioWebOrder(order = {}) {
  return CARDAPIO_WEB_NEW_ORDER_STATUSES.has(cardapioWebOrderStatus(order));
}

function normalizeCardapioWebOrder(order = {}, company = {}) {
  const customer = order.customer || order.client || order.consumer || {};
  const delivery = order.delivery || order.delivery_address || order.address || order.shipping || {};
  const address = delivery.address || delivery;
  const street = pickFirst(address.street, address.street_name, address.route, address.public_place);
  const number = pickFirst(address.number, address.street_number, address.house_number);
  const neighborhood = pickFirst(address.neighborhood, address.district, address.area);
  const city = pickFirst(address.city, address.city_name, company.cidade || 'Conchal');
  const state = pickFirst(address.state, address.uf, 'SP');
  const complement = pickFirst(address.complement, address.reference, address.landmark);
  const enderecoEntrega = pickFirst(
    order.delivery_address_text,
    order.deliveryAddress,
    delivery.formatted,
    delivery.full_address,
    joinAddress([street && number ? `${street}, ${number}` : street, neighborhood, `${city} - ${state}`])
  );
  const items = Array.isArray(order.items) ? order.items : Array.isArray(order.cart) ? order.cart : [];
  const recebidoEm = pickFirst(order.created_at, order.createdAt, order.created, order.date, order.updated_at, new Date().toISOString());
  const recebidoEmMs = externalOrderMs(recebidoEm);
  return {
    externalId: String(order.id || order.order_id || order.uuid || order.code || '').slice(0, 80),
    status: cardapioWebOrderStatus(order).slice(0, 60),
    origem: 'Cardapio Web',
    empresa: company.empresa || 'Empresa',
    cliente: cleanText(pickFirst(customer.name, customer.nome, order.customer_name, order.client_name, 'Cliente Cardapio Web'), 120),
    telefoneCliente: onlyDigits(pickFirst(customer.phone, customer.phone_number, customer.whatsapp, order.customer_phone, order.phone)).slice(0, 13),
    enderecoEntrega: cleanText(enderecoEntrega, 300),
    complemento: cleanText(complement, 160),
    itens: items.slice(0, 20).map((item) => ({
      nome: cleanText(pickFirst(item.name, item.item_name, item.product_name, item.description, 'Item'), 120),
      quantidade: Number(item.quantity || item.amount || item.qty || 1)
    })),
    valorPedido: money(order.total || order.total_price || order.total_amount || order.amount || 0),
    recebidoEm,
    recebidoEmMs,
    recebidoDia: recebidoEmMs ? dateKeySaoPaulo(new Date(recebidoEmMs)) : ''
  };
}

async function alreadyImportedIntegrationOrder(companyId, origem, externalId) {
  if (!externalId) return false;
  const doc = await db.collection('empresas')
    .doc(companyId)
    .collection('integracaoPedidos')
    .doc(externalOrderDocId(origem, externalId))
    .get();
  return doc.exists && !isUnsentLegacyImport(doc.data());
}

function integrationPendingRef(companyId, origem, externalId) {
  return db.collection('empresas')
    .doc(companyId)
    .collection('integracaoPedidosDisponiveis')
    .doc(externalOrderDocId(origem, externalId));
}

function integrationPreviewAsCaptured(order = {}) {
  const captured = normalizeCapturedOrder(order.origem || 'API', 'api', {
    externalId: order.externalId || order.orderId,
    customer: order.cliente,
    phone: order.telefoneCliente,
    address: order.enderecoEntrega,
    items: order.itens,
    orderTotal: order.valorPedido,
    deliveryFee: order.taxaEntregaPediplus
  });
  captured.receivedAtMs = Number(order.recebidoEmMs || Date.now());
  return captured;
}

async function dispatchIntegrationPreview(companyId, company, order, deliveryType) {
  const origem = order.origem || 'API';
  const externalId = order.externalId || order.orderId;
  const orderRef = db.collection('empresas')
    .doc(companyId)
    .collection('integracaoPedidos')
    .doc(externalOrderDocId(origem, externalId));
  return dispatchCapturedOrder(
    companyId,
    company,
    orderRef,
    integrationPreviewAsCaptured(order),
    { deliveryType, commissionPercent: 0, requireCustomerPhone: false,
      integrationPreview: true, clientRequestId: integrationDeliveryId(companyId, origem, externalId) }
  );
}

async function fetchCardapioWebLatestOrder(apiKey, storeCode, company, companyId) {
  const base = cardapioWebBaseUrl();
  const ordersUrl = `${base}/orders?${new URLSearchParams({ status: 'waiting_confirmation' }).toString()}`;
  const response = await fetch(ordersUrl, { headers: cardapioWebHeaders(apiKey, storeCode) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.message || data.error || `Cardapio Web respondeu HTTP ${response.status}. Confira token, codigo da loja e URL base.`);
    error.status = 502;
    throw error;
  }
  const orders = Array.isArray(data) ? data : Array.isArray(data.orders) ? data.orders : Array.isArray(data.data) ? data.data : [];
  if (!orders.length) {
    const error = new Error('Conectou na Cardapio Web, mas nao encontrei pedido recente para importar.');
    error.status = 404;
    throw error;
  }
  const today = dateKeySaoPaulo();
  let sawOld = false;
  let sawImported = false;
  let sawNotNew = false;
  const availableOrders = [];
  for (const candidate of orders.slice(0, 30)) {
    const orderId = candidate.id || candidate.order_id || candidate.uuid || candidate.code;
    let fullOrder = candidate;
    if (orderId) {
      const detail = await fetch(`${base}/orders/${encodeURIComponent(orderId)}`, { headers: cardapioWebHeaders(apiKey, storeCode) });
      if (detail.ok) {
        const detailData = await detail.json().catch(() => ({}));
        fullOrder = { ...candidate, ...(detailData && typeof detailData === 'object' ? detailData : {}) };
      }
    }
    const preview = normalizeCardapioWebOrder(fullOrder, company);
    if (!preview.externalId) continue;
    if (!isNewCardapioWebOrder(fullOrder)) {
      sawNotNew = true;
      continue;
    }
    if (!preview.recebidoEmMs || preview.recebidoDia !== today) {
      sawOld = true;
      continue;
    }
    if (await alreadyImportedIntegrationOrder(companyId, preview.origem, preview.externalId)) {
      sawImported = true;
      continue;
    }
    availableOrders.push(preview);
    if (availableOrders.length >= 10) break;
  }
  if (availableOrders.length) return availableOrders;
  const error = new Error(sawNotNew
    ? 'A Cardapio Web nao retornou pedido novo aguardando confirmacao. Pedidos em preparo, entregues, concluidos ou cancelados foram ignorados.'
    : sawImported
      ? 'Os pedidos novos encontrados na Cardapio Web ja foram enviados para os motoboys.'
      : sawOld
        ? 'A Cardapio Web retornou pedido antigo. Por seguranca, o MotoJa so importa pedidos novos de hoje.'
        : 'Conectou na Cardapio Web, mas nao encontrei pedido novo aguardando confirmacao.');
  error.status = 404;
  throw error;
}

app.post('/api/companies/me/integration/test', assertCompany, assertCompanyApproved, async (req, res, next) => {
  try {
    if (!req.company.integracaoTokenEncrypted) {
      return res.status(400).json({
        error: 'integration_token_missing',
        message: 'Nenhuma chave/API salva. Cole a chave da integracao, salve e teste novamente.'
      });
    }

    const company = publicCompany(req.company, req.companyId);
    const apiKey = decryptSecret(req.company.integracaoTokenEncrypted);
    const orderPreviews = await fetchCardapioWebLatestOrder(apiKey, req.company.integracaoCodigoLoja || '', company, req.companyId);
    const orderPreview = orderPreviews[0] || {};

    await req.companySnap.ref.set({
      ultimoTesteIntegracaoEm: admin.firestore.FieldValue.serverTimestamp(),
      ultimoTesteIntegracaoStatus: 'ok',
      ultimoTesteIntegracaoPedido: orderPreview.externalId || '',
      ultimoTesteIntegracaoQuantidade: orderPreviews.length,
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    const validUntilMs = Date.now() + 15 * 60 * 1000;
    const batch = db.batch();
    orderPreviews.forEach((order) => {
      batch.set(integrationPendingRef(req.companyId, order.origem, order.externalId), {
        origem: order.origem,
        pedidoId: order.externalId,
        recebidoEm: order.recebidoEm || '',
        recebidoEmMs: order.recebidoEmMs || 0,
        recebidoDia: order.recebidoDia || '',
        enderecoEntrega: order.enderecoEntrega || '',
        cliente: order.cliente || '',
        telefoneCliente: order.telefoneCliente || '',
        valorPedido: order.valorPedido || 0,
        validUntilMs,
        atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
    });
    await batch.commit();

    res.json({
      ok: true,
      mode: 'test_only',
      integracaoAtiva: !!req.company.integracaoAtiva,
      message: orderPreviews.length === 1
        ? '1 pedido novo aguardando confirmacao encontrado na Cardapio Web.'
        : `${orderPreviews.length} pedidos novos aguardando confirmacao encontrados na Cardapio Web.`,
      orderPreview,
      orderPreviews,
      totalPedidos: orderPreviews.length
    });
  } catch (error) {
    await req.companySnap.ref.set({
      ultimoTesteIntegracaoEm: admin.firestore.FieldValue.serverTimestamp(),
      ultimoTesteIntegracaoStatus: 'erro',
      ultimoTesteIntegracaoErro: String(error.message || 'erro').slice(0, 300),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true }).catch(() => {});
    next(error);
  }
});

// ── Cardápio Web: Automatic Polling System (in-memory, Firebase-friendly) ──

async function cardapioWebRefreshActiveCompanies() {
  try {
    const snapshot = await db.collection('empresas')
      .where('integracaoAtiva', '==', true)
      .where('integracaoTokenEncrypted', '!=', '')
      .select('integracaoTokenEncrypted', 'integracaoCodigoLoja', 'integracaoTipoEntrega', 'empresa', 'responsavel', 'telefoneContato', 'retirada', 'cidade', 'status', 'saldo', 'reservado')
      .get();
    const found = new Set();
    snapshot.docs.forEach((doc) => {
      const data = doc.data() || {};
      if (companyStatus(data) !== 'aprovada') return;
      const balance = companyBalance(data);
      if (balance.disponivel < MIN_INTEGRATION_BALANCE) return;
      const apiKey = decryptSecretSafe(data.integracaoTokenEncrypted);
      if (!apiKey) return;
      found.add(doc.id);
      cardapioWebActiveCompanies.set(doc.id, {
        apiKey,
        storeCode: data.integracaoCodigoLoja || '',
        tipoEntrega: data.integracaoTipoEntrega || 'Lanche / pizza / pastel / marmita',
        empresa: data.empresa || '',
        retirada: data.retirada || '',
        cidade: data.cidade || 'Conchal',
        companyData: data
      });
      if (!cardapioWebSeenOrders.has(doc.id)) cardapioWebSeenOrders.set(doc.id, new Set());
      if (!cardapioWebPendingOrders.has(doc.id)) cardapioWebPendingOrders.set(doc.id, new Map());
    });
    // Remove companies that are no longer active
    for (const companyId of cardapioWebActiveCompanies.keys()) {
      if (!found.has(companyId)) {
        cardapioWebActiveCompanies.delete(companyId);
        cardapioWebSeenOrders.delete(companyId);
        cardapioWebPendingOrders.delete(companyId);
      }
    }
    cardapioWebLastCompanyRefresh = Date.now();
    console.log(`[cardapioweb] ${cardapioWebActiveCompanies.size} empresa(s) ativa(s) carregada(s).`);
  } catch (error) {
    console.error('[cardapioweb] erro ao carregar empresas ativas:', error.message);
  }
}

function cardapioWebClearMidnight() {
  const today = dateKeySaoPaulo();
  for (const [companyId, seen] of cardapioWebSeenOrders.entries()) {
    // Keep a tag of the day; if day changed, clear seen orders
    if (seen._day && seen._day !== today) {
      seen.clear();
      cardapioWebPendingOrders.get(companyId)?.clear();
    }
    seen._day = today;
  }
}

async function cardapioWebPollSingleCompany(companyId, config) {
  try {
    const base = cardapioWebBaseUrl();
    const ordersUrl = `${base}/orders?${new URLSearchParams({ status: 'waiting_confirmation' }).toString()}`;
    const response = await fetch(ordersUrl, { headers: cardapioWebHeaders(config.apiKey, config.storeCode) });
    if (!response.ok) {
      console.error(`[cardapioweb] ${config.empresa || companyId}: API HTTP ${response.status}`);
      return;
    }
    const data = await response.json().catch(() => ({}));
    const orders = Array.isArray(data) ? data : Array.isArray(data.orders) ? data.orders : Array.isArray(data.data) ? data.data : [];
    if (!orders.length) return;

    const today = dateKeySaoPaulo();
    const seen = cardapioWebSeenOrders.get(companyId) || new Set();
    const pending = cardapioWebPendingOrders.get(companyId) || new Map();
    let newCount = 0;

    for (const candidate of orders.slice(0, 15)) {
      const orderId = candidate.id || candidate.order_id || candidate.uuid || candidate.code;
      if (!orderId) continue;
      const externalIdStr = String(orderId).slice(0, 80);

      // Already seen in memory? Skip (ZERO Firebase cost)
      if (seen.has(externalIdStr)) continue;

      // Not a new order? Skip
      if (!isNewCardapioWebOrder(candidate)) {
        seen.add(externalIdStr);
        continue;
      }

      // Fetch full order details
      let fullOrder = candidate;
      try {
        const detail = await fetch(`${base}/orders/${encodeURIComponent(orderId)}`, { headers: cardapioWebHeaders(config.apiKey, config.storeCode) });
        if (detail.ok) {
          const detailData = await detail.json().catch(() => ({}));
          fullOrder = { ...candidate, ...(detailData && typeof detailData === 'object' ? detailData : {}) };
        }
      } catch {}

      const preview = normalizeCardapioWebOrder(fullOrder, { empresa: config.empresa, cidade: config.cidade });
      if (!preview.externalId) continue;

      // Only today's orders
      if (!preview.recebidoEmMs || preview.recebidoDia !== today) {
        seen.add(externalIdStr);
        continue;
      }

      // Mark as seen in memory
      seen.add(externalIdStr);

      // Add to pending orders (in memory)
      pending.set(externalIdStr, {
        ...preview,
        receivedAtMs: Date.now(),
        companyId
      });
      newCount++;
    }

    if (newCount > 0) {
      console.log(`[cardapioweb] ${config.empresa || companyId}: ${newCount} pedido(s) novo(s) encontrado(s).`);
      // Notify frontend via Socket.IO
      io.to(`company:${companyId}`).emit('cardapioweb:new-orders', {
        orders: Array.from(pending.values()),
        total: pending.size,
        at: Date.now()
      });
    }
  } catch (error) {
    console.error(`[cardapioweb] ${config.empresa || companyId}: erro no polling:`, error.message);
  }
}

async function cardapioWebPollAll() {
  // Refresh company list every 5 minutes (1 Firebase read)
  if (Date.now() - cardapioWebLastCompanyRefresh > CARDAPIO_WEB_COMPANIES_REFRESH_MS) {
    await cardapioWebRefreshActiveCompanies();
  }
  // Clear seen orders at midnight (São Paulo time)
  cardapioWebClearMidnight();

  // Poll each active company (API calls only, zero Firebase)
  for (const [companyId, config] of cardapioWebActiveCompanies.entries()) {
    await cardapioWebPollSingleCompany(companyId, config);
    // Small delay between companies to respect rate limits
    if (cardapioWebActiveCompanies.size > 1) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
}

// ── Endpoint: Get pending orders from in-memory (ZERO Firebase reads) ──
app.get('/api/companies/me/integration/pending-orders', assertCompany, assertCompanyApproved, (req, res) => {
  const pending = cardapioWebPendingOrders.get(req.companyId);
  const orders = pending ? Array.from(pending.values()) : [];
  res.json({ ok: true, orders, total: orders.length });
});

// ── Endpoint: Accept and dispatch a pending order ──
app.post('/api/companies/me/integration/pending-orders/:orderId/accept', assertCompany, assertCompanyApproved, async (req, res, next) => {
  try {
    const orderId = String(req.params.orderId || '').slice(0, 80);
    const pending = cardapioWebPendingOrders.get(req.companyId);
    const order = pending?.get(orderId);
    if (!order) {
      return res.status(404).json({ error: 'pedido_nao_encontrado', message: 'Pedido nao encontrado ou ja foi aceito.' });
    }

    const balance = companyBalance(req.company || {});
    if (balance.disponivel < MIN_INTEGRATION_BALANCE) {
      return res.status(402).json({
        error: 'saldo_insuficiente',
        message: `Saldo insuficiente (R$ ${balance.disponivel.toFixed(2).replace('.', ',')}). E necessario ter no minimo R$ 6,50 de saldo para liberar e chamar motoboy. Adicione saldo no Financeiro.`
      });
    }

    const dispatch = await dispatchIntegrationPreview(
      req.companyId,
      req.company,
      order,
      req.company.integracaoTipoEntrega || 'Lanche / pizza / pastel / marmita'
    );

    // Remove from pending (memory)
    pending.delete(orderId);

    // Notify frontend to update the list
    io.to(`company:${req.companyId}`).emit('cardapioweb:order-accepted', { orderId, at: Date.now() });

    // Return order data so frontend can fill the delivery form
    res.json({
      ok: true,
      message: `Pedido ${orderId} enviado para os motoboys.`,
      order,
      dispatch
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/companies/me/integration/pending-orders/:orderId/cancel', assertCompany, assertCompanyApproved, async (req, res, next) => {
  try {
    const orderId = String(req.params.orderId || '').slice(0, 80);
    const pending = cardapioWebPendingOrders.get(req.companyId);
    if (pending) pending.delete(orderId);
    const seen = cardapioWebSeenOrders.get(req.companyId) || new Set();
    seen.add(orderId);

    const docId = externalOrderDocId('Cardapio Web', orderId);
    await db.collection('empresas').doc(req.companyId).collection('integracaoPedidos').doc(docId).set({
      origem: 'Cardapio Web',
      pedidoId: orderId,
      status: 'cancelado',
      canceladoEm: admin.firestore.FieldValue.serverTimestamp(),
      canceladoEmMs: Date.now()
    }, { merge: true });

    io.to(`company:${req.companyId}`).emit('cardapioweb:order-accepted', { orderId, at: Date.now() });
    res.json({ ok: true, message: `Pedido ${orderId} cancelado.` });
  } catch (error) {
    next(error);
  }
});

// ── Start polling on server boot ──
cardapioWebRefreshActiveCompanies().then(() => {
  console.log('[cardapioweb] polling automatico iniciado (intervalo: 45s).');
  setInterval(() => {
    dbUsage.run('rotina: integracao CardapioWeb', () => cardapioWebPollAll()).catch((error) => console.error('[cardapioweb] erro no polling geral:', error.message));
  }, CARDAPIO_WEB_POLL_INTERVAL_MS);
}).catch((error) => {
  console.error('[cardapioweb] erro ao iniciar polling:', error.message);
});

// ── PediPlus: Automatic Polling System (in-memory, Firebase-friendly) ──

function normalizePediplusDelivery(delivery = {}, company = {}) {
  const customer = delivery.customer || {};
  const payment = delivery.payment || {};
  const items = Array.isArray(delivery.items) ? delivery.items : [];
  const orderNumber = delivery.order_number || delivery.display_id || delivery.id || '';
  const externalId = String(orderNumber).replace(/^#/, '').trim().slice(0, 80);
  const itemsFormatted = items.map((item) => {
    const addons = Array.isArray(item.addons) && item.addons.length ? ` (${item.addons.join(', ')})` : '';
    return {
      nome: cleanText(`${item.name || 'Item'}${addons}`, 150),
      quantidade: Number(item.quantity || 1)
    };
  });
  const recebidoEm = pickFirst(delivery.created_at, delivery.createdAt, new Date().toISOString());
  const recebidoEmMs = externalOrderMs(recebidoEm);
  return {
    origem: 'PediPlus',
    externalId,
    orderId: externalId,
    status: cleanText(delivery.status || 'pendente', 40),
    empresa: company.empresa || 'Empresa',
    cliente: cleanText(customer.name || 'Cliente PediPlus', 120),
    telefoneCliente: onlyDigits(customer.phone).slice(0, 13),
    enderecoEntrega: cleanText(customer.address || '', 300),
    complemento: cleanText(delivery.notes || '', 160),
    itens: itemsFormatted,
    valorPedido: money(payment.total || 0),
    taxaEntregaPediplus: money(payment.delivery_fee || 0),
    formaPagamento: cleanText(payment.method || '', 40),
    trocoPara: money(payment.change_for || 0),
    recebidoEm,
    recebidoEmMs,
    recebidoDia: recebidoEmMs ? dateKeySaoPaulo(new Date(recebidoEmMs)) : ''
  };
}

async function updatePediplusOrderStatus(token, orderNumber, status = 'saiu_para_entrega', driverName = 'Motoboy Nexus') {
  try {
    const num = Number(String(orderNumber).replace(/\D/g, ''));
    if (!num) return false;
    const url = 'https://pediplus.online/api/public/deliveries';
    const response = await fetch(url, {
      method: 'PATCH',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify({
        order_number: num,
        status,
        driver_name: driverName
      })
    });
    console.log(`[pediplus] status update #${num} -> ${status}: HTTP ${response.status}`);
    return response.ok;
  } catch (error) {
    console.error('[pediplus] erro ao atualizar status:', error.message);
    return false;
  }
}

async function pediplusRefreshActiveCompanies() {
  try {
    const snapshot = await db.collection('empresas')
      .where('pediplusAtivo', '==', true)
      .where('pediplusTokenEncrypted', '!=', '')
      .select('pediplusTokenEncrypted', 'pediplusTipoEntrega', 'empresa', 'responsavel', 'telefoneContato', 'retirada', 'cidade', 'status', 'saldo', 'reservado')
      .get();
    const found = new Set();
    snapshot.docs.forEach((doc) => {
      const data = doc.data() || {};
      if (companyStatus(data) !== 'aprovada') return;
      const balance = companyBalance(data);
      if (balance.disponivel < MIN_INTEGRATION_BALANCE) return;
      const apiKey = decryptSecretSafe(data.pediplusTokenEncrypted);
      if (!apiKey) return;
      found.add(doc.id);
      pediplusActiveCompanies.set(doc.id, {
        apiKey,
        tipoEntrega: data.pediplusTipoEntrega || 'Acai / pote de sorvete',
        empresa: data.empresa || '',
        retirada: data.retirada || '',
        cidade: data.cidade || 'Conchal',
        companyData: data
      });
      if (!pediplusSeenOrders.has(doc.id)) pediplusSeenOrders.set(doc.id, new Set());
      if (!pediplusPendingOrders.has(doc.id)) pediplusPendingOrders.set(doc.id, new Map());
    });
    for (const companyId of pediplusActiveCompanies.keys()) {
      if (!found.has(companyId)) {
        pediplusActiveCompanies.delete(companyId);
        pediplusSeenOrders.delete(companyId);
        pediplusPendingOrders.delete(companyId);
      }
    }
    pediplusLastCompanyRefresh = Date.now();
    console.log(`[pediplus] ${pediplusActiveCompanies.size} empresa(s) ativa(s) carregada(s).`);
  } catch (error) {
    console.error('[pediplus] erro ao carregar empresas ativas:', error.message);
  }
}

function pediplusClearMidnight() {
  const today = dateKeySaoPaulo();
  for (const [companyId, seen] of pediplusSeenOrders.entries()) {
    if (seen._day && seen._day !== today) {
      seen.clear();
      pediplusPendingOrders.get(companyId)?.clear();
    }
    seen._day = today;
  }
}

async function pediplusPollSingleCompany(companyId, config) {
  try {
    const url = 'https://pediplus.online/api/public/deliveries';
    const response = await fetch(url, {
      headers: {
        'Authorization': `Bearer ${config.apiKey}`,
        'Accept': 'application/json'
      }
    });
    if (!response.ok) {
      console.error(`[pediplus] ${config.empresa || companyId}: HTTP ${response.status}`);
      return;
    }
    const data = await response.json().catch(() => ({}));
    const deliveries = Array.isArray(data.deliveries) ? data.deliveries : (Array.isArray(data) ? data : []);
    if (!deliveries.length) return;

    const today = dateKeySaoPaulo();
    const seen = pediplusSeenOrders.get(companyId) || new Set();
    const pending = pediplusPendingOrders.get(companyId) || new Map();
    let newCount = 0;

    for (const candidate of deliveries.slice(0, 20)) {
      const preview = normalizePediplusDelivery(candidate, { empresa: config.empresa, cidade: config.cidade });
      if (!preview.externalId) continue;

      if (/cancel|entregue|finaliz|conclu|delivered|completed/.test(normalizeText(preview.status))) {
        seen.add(preview.externalId);
        continue;
      }

      if (seen.has(preview.externalId)) continue;

      // Only today's orders
      if (preview.recebidoDia && preview.recebidoDia !== today) {
        seen.add(preview.externalId);
        continue;
      }

      // Check if already imported/dispatched in Firestore
      if (await alreadyImportedIntegrationOrder(companyId, preview.origem, preview.externalId)) {
        seen.add(preview.externalId);
        continue;
      }

      const order = {
        ...preview,
        receivedAtMs: Date.now(),
        companyId
      };

      try {
        const dispatch = await dispatchIntegrationPreview(
          companyId,
          config.companyData,
          order,
          config.tipoEntrega || 'Acai / pote de sorvete'
        );
        seen.add(preview.externalId);
        pending.delete(preview.externalId);
        if (dispatch.deliveryId) {
          await updatePediplusOrderStatus(config.apiKey, preview.externalId, 'saiu_para_entrega', 'MotoJa Entregador');
          io.to(`company:${companyId}`).emit('pediplus:order-accepted', {
            orderId: preview.externalId,
            deliveryId: dispatch.deliveryId,
            at: Date.now()
          });
        }
      } catch (error) {
        seen.add(preview.externalId);
        pending.set(preview.externalId, {
          ...order,
          dispatchError: cleanText(error.message || 'Nao foi possivel chamar o motoboy automaticamente.', 300)
        });
        newCount++;
        console.error(`[pediplus] ${config.empresa || companyId}: pedido ${preview.externalId} ficou para revisao:`, error.message);
      }
    }

    if (newCount > 0) {
      console.log(`[pediplus] ${config.empresa || companyId}: ${newCount} pedido(s) novo(s) encontrado(s).`);
      io.to(`company:${companyId}`).emit('pediplus:new-orders', {
        orders: Array.from(pending.values()),
        total: pending.size,
        at: Date.now()
      });
    }
  } catch (error) {
    console.error(`[pediplus] ${config.empresa || companyId}: erro no polling:`, error.message);
  }
}

async function pediplusPollAll() {
  if (Date.now() - pediplusLastCompanyRefresh > PEDIPLUS_COMPANIES_REFRESH_MS) {
    await pediplusRefreshActiveCompanies();
  }
  pediplusClearMidnight();

  for (const [companyId, config] of pediplusActiveCompanies.entries()) {
    await pediplusPollSingleCompany(companyId, config);
    if (pediplusActiveCompanies.size > 1) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
}

app.post('/api/companies/me/pediplus/save', assertCompany, assertCompanyApproved, async (req, res, next) => {
  try {
    const token = typeof req.body.token === 'string' ? req.body.token.trim() : '';
    const ativo = req.body.ativo !== undefined ? !!req.body.ativo : !!req.body.ativa;
    const tipoEntrega = String(req.body.tipoEntrega || 'Acai / pote de sorvete').slice(0, 50);
    const tokenFinal = token || decryptSecretSafe(req.company.pediplusTokenEncrypted || '');

    const balance = companyBalance(req.company || {});
    if (ativo && balance.disponivel < MIN_INTEGRATION_BALANCE) {
      return res.status(400).json({
        error: 'saldo_insuficiente',
        message: `Saldo insuficiente (R$ ${balance.disponivel.toFixed(2).replace('.', ',')}). Para ativar o modo automatico e necessario ter no minimo R$ 6,50 de saldo disponivel. Adicione saldo no Financeiro primeiro.`
      });
    }
    if (ativo && !tokenFinal) {
      return res.status(400).json({
        error: 'pediplus_token_indisponivel',
        message: 'O token salvo nao pode mais ser aberto pelo servidor. Clique em Trocar token, cole novamente o Token Secreto do PediPlus e tente ligar.'
      });
    }

    if (ativo) {
      let testResponse;
      try {
        testResponse = await fetch('https://pediplus.online/api/public/deliveries?status=pendentes', {
          headers: {
            'Authorization': `Bearer ${tokenFinal}`,
            'Accept': 'application/json'
          },
          signal: AbortSignal.timeout(12000)
        });
      } catch (_error) {
        return res.status(502).json({
          error: 'pediplus_indisponivel',
          message: 'Nao consegui falar com o PediPlus agora. O automatico continua desligado; tente novamente em instantes.'
        });
      }
      if (!testResponse.ok) {
        return res.status(400).json({
          error: 'pediplus_token_invalido',
          message: testResponse.status === 401 || testResponse.status === 403
            ? 'O PediPlus recusou o token salvo. Clique em Trocar token e cole um Token Secreto valido.'
            : `O PediPlus respondeu com erro ${testResponse.status}. O automatico continua desligado.`
        });
      }
    }

    const updates = {
      pediplusAtivo: ativo,
      pediplusTipoEntrega: tipoEntrega,
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    };
    let tokenSalvo = false;
    if (token) {
      updates.pediplusTokenEncrypted = encryptSecret(token);
      tokenSalvo = true;
    }
    await req.companySnap.ref.set(updates, { merge: true });

    if (ativo && tokenFinal && balance.disponivel >= MIN_INTEGRATION_BALANCE) {
      pediplusActiveCompanies.set(req.companyId, {
        apiKey: tokenFinal,
        tipoEntrega,
        empresa: req.company.empresa || '',
        retirada: req.company.retirada || '',
        cidade: req.company.cidade || 'Conchal',
        companyData: req.company
      });
      if (!pediplusSeenOrders.has(req.companyId)) pediplusSeenOrders.set(req.companyId, new Set());
      if (!pediplusPendingOrders.has(req.companyId)) pediplusPendingOrders.set(req.companyId, new Map());
      pediplusPollSingleCompany(req.companyId, pediplusActiveCompanies.get(req.companyId)).catch(console.error);
    } else if (!ativo) {
      pediplusActiveCompanies.delete(req.companyId);
    }

    res.json({
      ok: true,
      pediplusAtivo: ativo,
      pediplusProtegido: !!(tokenSalvo || req.company.pediplusTokenEncrypted),
      pediplusTipoEntrega: tipoEntrega,
      message: ativo ? 'PediPlus ativo e sincronizando.' : 'PediPlus desativado.'
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/companies/me/pediplus/test', assertCompany, assertCompanyApproved, async (req, res, next) => {
  try {
    const rawToken = String(req.body.token || '').trim();
    const token = rawToken || decryptSecretSafe(req.company.pediplusTokenEncrypted || '');
    if (!token) {
      return res.status(400).json({ error: 'token_missing', message: 'Cole o Token do PediPlus ou salve antes de testar.' });
    }
    const response = await fetch('https://pediplus.online/api/public/deliveries?status=pendentes', {
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/json'
      }
    });
    if (!response.ok) {
      return res.status(response.status).json({
        error: 'pediplus_error',
        message: `PediPlus respondeu HTTP ${response.status}. Verifique se o token esta correto.`
      });
    }
    const data = await response.json().catch(() => ({}));
    const store = data.store || {};
    const deliveries = Array.isArray(data.deliveries) ? data.deliveries : [];
    res.json({
      ok: true,
      message: `Conexao com ${store.name || 'PediPlus'} bem sucedida!`,
      store,
      total: deliveries.length,
      deliveries
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/companies/me/pediplus/pending-orders', assertCompany, assertCompanyApproved, (req, res) => {
  const pending = pediplusPendingOrders.get(req.companyId);
  const orders = pending ? Array.from(pending.values()) : [];
  res.json({ ok: true, orders, total: orders.length });
});

app.post('/api/companies/me/pediplus/pending-orders/:orderId/accept', assertCompany, assertCompanyApproved, async (req, res, next) => {
  try {
    const orderId = String(req.params.orderId || '').slice(0, 80);
    const pending = pediplusPendingOrders.get(req.companyId);
    const order = pending?.get(orderId);
    if (!order) {
      return res.status(404).json({ error: 'pedido_nao_encontrado', message: 'Pedido nao encontrado ou ja foi aceito.' });
    }

    const balance = companyBalance(req.company || {});
    if (balance.disponivel < MIN_INTEGRATION_BALANCE) {
      return res.status(402).json({
        error: 'saldo_insuficiente',
        message: `Saldo insuficiente (R$ ${balance.disponivel.toFixed(2).replace('.', ',')}). E necessario ter no minimo R$ 6,50 de saldo para liberar e chamar motoboy. Adicione saldo no Financeiro.`
      });
    }

    const dispatch = await dispatchIntegrationPreview(
      req.companyId,
      req.company,
      order,
      req.company.pediplusTipoEntrega || 'Acai / pote de sorvete'
    );

    pending.delete(orderId);
    io.to(`company:${req.companyId}`).emit('pediplus:order-accepted', { orderId, at: Date.now() });

    if (req.company.pediplusTokenEncrypted) {
      const token = decryptSecretSafe(req.company.pediplusTokenEncrypted);
      if (token) {
        updatePediplusOrderStatus(token, orderId, 'saiu_para_entrega', 'MotoJa Entregador').catch(console.error);
      }
    }

    res.json({ ok: true, message: `Pedido ${orderId} enviado para os motoboys.`, order, dispatch });
  } catch (error) {
    next(error);
  }
});

app.post('/api/companies/me/pediplus/pending-orders/:orderId/cancel', assertCompany, assertCompanyApproved, async (req, res, next) => {
  try {
    const orderId = String(req.params.orderId || '').slice(0, 80);
    const pending = pediplusPendingOrders.get(req.companyId);
    if (pending) pending.delete(orderId);
    const seen = pediplusSeenOrders.get(req.companyId) || new Set();
    seen.add(orderId);

    const docId = externalOrderDocId('PediPlus', orderId);
    await db.collection('empresas').doc(req.companyId).collection('integracaoPedidos').doc(docId).set({
      origem: 'PediPlus',
      pedidoId: orderId,
      status: 'cancelado',
      canceladoEm: admin.firestore.FieldValue.serverTimestamp(),
      canceladoEmMs: Date.now()
    }, { merge: true });

    io.to(`company:${req.companyId}`).emit('pediplus:order-accepted', { orderId, at: Date.now() });
    res.json({ ok: true, message: `Pedido ${orderId} cancelado.` });
  } catch (error) {
    next(error);
  }
});

pediplusRefreshActiveCompanies().then(() => {
  console.log('[pediplus] polling automatico iniciado (intervalo: 45s).');
  setInterval(() => {
    dbUsage.run('rotina: integracao PediPlus', () => pediplusPollAll()).catch((error) => console.error('[pediplus] erro no polling geral:', error.message));
  }, PEDIPLUS_POLL_INTERVAL_MS);
}).catch((error) => {
  console.error('[pediplus] erro ao iniciar polling:', error.message);
});

app.get('/api/company/balance', assertCompany, async (req, res) => {
  res.json({ ok: true, telefoneEmpresa: req.companyId, ...companyBalance(req.company) });
});

const companyReportCache = new Map();
const companyReportLimiter = rateLimit({ windowMs: 60 * 1000, max: 10, keyGenerator: req => req.companyId,
  message: { error: 'relatorio_limite', message: 'Aguarde um minuto antes de atualizar novamente.' } });

app.get('/api/companies/:phone/delivery-report', assertCompany, companyReportLimiter, async (req, res, next) => {
  try {
    const phone = onlyDigits(req.params.phone);
    if (phone.length < 10 || phone.length > 11) return res.status(400).json({ error: 'telefone_empresa_invalido' });
    if (phone !== req.companyId) return res.status(403).json({ error: 'empresa_nao_autorizada' });
    const today = todayKeySaoPaulo();
    const sinceMs = Number(req.query.sinceMs || new Date(today + 'T00:00:00-03:00').getTime());
    const untilMs = Number(req.query.untilMs || new Date(today + 'T23:59:59.999-03:00').getTime());
    if (!Number.isSafeInteger(sinceMs) || !Number.isSafeInteger(untilMs) || sinceMs <= 0 || untilMs < sinceMs || untilMs - sinceMs >= 31 * 86400000) {
      return res.status(400).json({ error: 'periodo_relatorio_invalido', message: 'Escolha um período de até 31 dias, com início anterior ao fim.' });
    }
    const key = phone + ':' + sinceMs + ':' + untilMs;
    const cached = companyReportCache.get(key);
    res.set('Cache-Control', 'no-store');
    if (cached && cached.expiresAt > Date.now()) return res.json(cached.payload);
    let snapshot, indexed = true;
    try {
      snapshot = await db.collection('entregas').where('telefoneEmpresa', '==', phone)
        .where('criadaEm', '>=', admin.firestore.Timestamp.fromMillis(sinceMs))
        .where('criadaEm', '<=', admin.firestore.Timestamp.fromMillis(untilMs))
        .orderBy('criadaEm', 'desc').limit(501).get();
    } catch (error) {
      if (error.code !== 9 && error.code !== 'failed-precondition') throw error;
      // Keep existing accounts usable while a new Firestore index is building.
      indexed = false;
      snapshot = await db.collection('entregas').where('telefoneEmpresa', '==', phone).limit(501).get();
    }
    const deliveries = snapshot.docs.slice(0, 500).map(doc => ({ ...doc.data(), id: doc.id }))
      .filter(item => timestampMs(item.criadaEm) >= sinceMs && timestampMs(item.criadaEm) <= untilMs);
    const firstDay = dateKeySaoPaulo(new Date(sinceMs));
    const lastDay = dateKeySaoPaulo(new Date(untilMs));
    const plansSnap = await db.collection('empresas').doc(phone).collection('planosDiarios')
      .where('dia', '>=', firstDay).where('dia', '<=', lastDay).limit(200).get();
    const incomplete = snapshot.docs.length > 500;
    const payload = buildCompanyDeliveryReport(deliveries, plansSnap.docs.map(doc => ({ ...doc.data(), dia: doc.data().dia || doc.id })),
      { timestampMs, money, deliverySplit, bairroFromAddress }, {
        sinceMs, untilMs, empresa: req.company.empresa || 'Empresa', parcial: incomplete,
        aviso: incomplete ? (indexed ? 'Mais de 500 chamadas neste período. Escolha um período menor para baixar o fechamento completo.' : 'O índice do histórico está sendo preparado. Este relatório é parcial e os downloads ficam bloqueados para evitar um fechamento incompleto.') : ''
      });
    for (const [cacheKey, value] of companyReportCache) if (value.expiresAt <= Date.now()) companyReportCache.delete(cacheKey);
    if (companyReportCache.size >= 10) companyReportCache.delete(companyReportCache.keys().next().value);
    companyReportCache.set(key, { payload, expiresAt: Date.now() + 60000 });
    return res.json(payload);
  } catch (error) { next(error); }
});

app.post('/api/companies/deposit-request', assertCompany, assertCompanyApproved, createRideLimiter, async (req, res, next) => {
  try {
    const deposit = depositPublicData({
      ...req.body,
      empresa: req.company.empresa || req.body.empresa,
      responsavel: req.company.responsavel || req.body.responsavel,
      telefoneEmpresa: req.companyId
    });
    if (!deposit.empresa || !deposit.responsavel || deposit.telefoneEmpresa.length < 10 || deposit.telefoneEmpresa.length > 11) {
      return res.status(400).json({ error: 'preencha_empresa_responsavel_telefone' });
    }
    if (!deposit.valor || deposit.valor < 10 || deposit.valor > 5000) {
      return res.status(400).json({ error: 'valor_deposito_invalido', message: 'Deposito deve ser entre R$ 10,00 e R$ 5.000,00.' });
    }

    const companyRef = req.companySnap.ref;
    const depositRef = db.collection('depositos').doc();
    await db.runTransaction(async (tx) => {
      tx.set(companyRef, {
        empresa: deposit.empresa,
        responsavel: deposit.responsavel,
        telefoneEmpresa: deposit.telefoneEmpresa,
        saldo: admin.firestore.FieldValue.increment(0),
        reservado: admin.firestore.FieldValue.increment(0),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });

      tx.set(depositRef, {
        ...deposit,
        metodo: 'pix_manual',
        empresaId: deposit.telefoneEmpresa,
        status: 'pendente',
        criadaEm: admin.firestore.FieldValue.serverTimestamp(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      });
    });

    const msg = `Ola, segue o comprovante do deposito Nexus MotoJa.\n\nEmpresa: ${deposit.empresa}\nResponsavel: ${deposit.responsavel}\nWhatsApp: ${deposit.telefoneEmpresa}\nValor: ${deposit.valor.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}\nCodigo do deposito: ${depositRef.id}\n\nVou anexar o comprovante nesta conversa. O saldo sera liberado depois da conferencia.`;
    res.status(201).json({
      ok: true,
      depositId: depositRef.id,
      status: 'pendente',
      pixKey: OWNER_PIX_KEY,
      whatsapp: whatsappLink(OWNER_WHATSAPP, msg)
    });
  } catch (error) {
    next(error);
  }
});


const companyDepositLimiter = rateLimit({ windowMs: 60 * 1000, max: 10, keyGenerator: req => req.companyId,
  standardHeaders: true, legacyHeaders: false,
  message: { message: 'Aguarde um minuto antes de conferir a recarga novamente.' } });
const depositVerificationCache = new Map();
const depositVerificationsRunning = new Set();

async function ownCompanyDeposit(req, explicitId = '') {
  const id = explicitId || req.company.mercadoPagoEmpresa?.ultimoDepositoId || '';
  if (!id) return null;
  if (!/^[\w-]{1,100}$/.test(id)) { const error = new Error('Recarga não encontrada.'); error.status = 404; throw error; }
  const snap = await db.collection('depositos').doc(id).get();
  if (!snap.exists || onlyDigits(snap.data().empresaId || snap.data().telefoneEmpresa) !== req.companyId
    || snap.data().metodo !== 'mercadopago') {
    const error = new Error('Recarga não encontrada nesta conta.'); error.status = 404; throw error;
  }
  return snap;
}

app.get('/api/companies/me/deposit', assertCompany, assertCompanyApproved, companyDepositLimiter, async (req, res, next) => {
  try {
    const snap = await ownCompanyDeposit(req, String(req.query.id || ''));
    res.set('Cache-Control', 'no-store');
    return res.json({ ok: true, available: !!process.env.MP_OWNER_ACCESS_TOKEN,
      deposit: snap ? companyDepositView(snap.id, snap.data()) : null });
  } catch (error) { next(error); }
});

app.post('/api/companies/me/deposit/verify', assertCompany, assertCompanyApproved, companyDepositLimiter, async (req, res, next) => {
  let verificationKey = '', verificationAcquired = false;
  try {
    const snap = await ownCompanyDeposit(req, String(req.body.depositId || ''));
    if (!snap) return res.status(404).json({ message: 'Nenhuma recarga automática encontrada.' });
    verificationKey = snap.id;
    const recent = depositVerificationCache.get(verificationKey) || 0;
    const current = companyDepositView(snap.id, snap.data());
    if (!current.creditado && current.status !== 'credito_estornado'
      && Date.now() - recent > 30 * 1000 && !depositVerificationsRunning.has(verificationKey)) {
      depositVerificationsRunning.add(verificationKey); verificationAcquired = true;
      // Cooldown also applies on provider errors, avoiding expensive repeated retries.
      if (depositVerificationCache.size >= 1000) depositVerificationCache.delete(depositVerificationCache.keys().next().value);
      depositVerificationCache.set(verificationKey, Date.now());
      const search = await mpFetch(`/v1/payments/search?external_reference=${encodeURIComponent(`deposit:${snap.id}`)}&sort=date_created&criteria=desc&limit=10`,
        { token: requiredEnv('MP_OWNER_ACCESS_TOKEN') });
      const results = (Array.isArray(search.results) ? search.results : [])
        .filter(payment => payment.external_reference === `deposit:${snap.id}`);
      const payment = results.find(payment => payment.status === 'approved') || results[0];
      if (payment) {
        // Fetch the payment itself; redirects, screenshots and client values cannot approve credit.
        const authoritative = await mpFetch(`/v1/payments/${payment.id}`, { token: requiredEnv('MP_OWNER_ACCESS_TOKEN') });
        if (String(authoritative.id) !== String(payment.id)) throw new Error('Pagamento retornado inválido.');
        await applyCompanyDepositPayment(authoritative, snap.id);
      }
    }
    const fresh = await snap.ref.get();
    res.set('Cache-Control', 'no-store');
    return res.json({ ok: true, deposit: companyDepositView(fresh.id, fresh.data()),
      balance: companyBalance((await req.companySnap.ref.get()).data() || {}) });
  } catch (error) { next(error); }
  finally { if (verificationAcquired) depositVerificationsRunning.delete(verificationKey); }
});

app.post('/api/companies/deposit-preference', assertCompany, assertCompanyApproved, companyDepositLimiter, async (req, res, next) => {
  let depositRef, claimed = false;
  try {
    const deposit = {
      ...depositPublicData({ ...req.body, empresa: req.company.empresa, responsavel: req.company.responsavel,
        telefoneEmpresa: req.companyId, metodo: 'mercadopago' }), email: req.company.email || ''
    };
    if (!deposit.valor || deposit.valor < 10 || deposit.valor > 5000)
      return res.status(400).json({ error: 'valor_deposito_invalido', message: 'Depósito deve ser entre R$ 10,00 e R$ 5.000,00.' });
    requiredEnv('MP_OWNER_ACCESS_TOKEN');
    const requestId = String(req.body.requestId || '');
    if (requestId && !/^[a-zA-Z0-9-]{16,80}$/.test(requestId))
      return res.status(400).json({ message: 'Identificador de recarga inválido.' });
    depositRef = requestId ? db.collection('depositos').doc(`mp_${hashSecret(`${req.companyId}:${requestId}`)}`)
      : db.collection('depositos').doc();
    let existing;
    await db.runTransaction(async tx => {
      const snap = await tx.get(depositRef);
      if (snap.exists) { existing = snap.data(); return; }
      tx.create(depositRef, { ...deposit, empresaId: req.companyId, metodo: 'mercadopago', status: 'criando_pagamento',
        criadaEm: admin.firestore.FieldValue.serverTimestamp(), atualizadaEm: admin.firestore.FieldValue.serverTimestamp() });
      claimed = true;
    });
    if (existing) {
      if (money(existing.valor) !== deposit.valor) return res.status(409).json({ message: 'Esta recarga já foi criada com outro valor. Atualize a página.' });
      const view = companyDepositView(depositRef.id, existing);
      if (view.checkoutUrl || view.creditado || view.status === 'credito_estornado')
        return res.json({ ok: true, depositId: depositRef.id, status: view.status, initPoint: view.checkoutUrl, reused: true });
      return res.status(409).json({ message: 'Esta recarga está sendo preparada ou precisa de conferência. Consulte o status antes de criar outra.', depositId: depositRef.id });
    }
    const preference = await createCompanyDepositPreference(depositRef.id, deposit);
    const initPoint = safeDepositCheckout(preference.initPoint);
    if (!initPoint) throw new Error('O Mercado Pago não retornou um checkout válido. Tente novamente mais tarde.');
    await db.runTransaction(async tx => {
      const snap = await tx.get(depositRef);
      const data = snap.data() || {};
      tx.set(req.companySnap.ref, { pagamentoModo: 'mercadopago',
        mercadoPagoEmpresa: { ultimoPreferenceId: preference.preferenceId, ultimoDepositoId: depositRef.id,
          atualizadoEm: admin.firestore.FieldValue.serverTimestamp() }, atualizadaEm: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
      tx.set(depositRef, { status: data.aprovadoEm || data.creditoEstornadoEm ? data.status : 'aguardando_pagamento',
        mercadoPago: { ...(data.mercadoPago || {}), preferenceId: preference.preferenceId, initPoint,
          criadoEm: admin.firestore.FieldValue.serverTimestamp() }, atualizadaEm: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    });
    return res.status(201).json({ ok: true, depositId: depositRef.id, status: 'aguardando_pagamento', initPoint });
  } catch (error) {
    if (claimed && depositRef) await depositRef.set({ preparacaoFalhouEm: admin.firestore.FieldValue.serverTimestamp() }, { merge: true }).catch(() => {});
    next(error);
  }
});

app.post('/api/admin/deposits/:depositId/approve', assertOwner, async (req, res, next) => {
  try {
    const depositRef = db.collection('depositos').doc(String(req.params.depositId || ''));
    let result = null;

    await db.runTransaction(async (tx) => {
      const depositSnap = await tx.get(depositRef);
      if (!depositSnap.exists) {
        const error = new Error('Deposito nao encontrado.');
        error.status = 404;
        throw error;
      }

      const deposit = depositSnap.data();
      if (deposit.status !== 'pendente') {
        const error = new Error('Deposito ja foi processado.');
        error.status = 409;
        throw error;
      }

      const companyRef = companyRefFromPhone(deposit.telefoneEmpresa);
      if (!companyRef) {
        const error = new Error('Telefone da empresa invalido no deposito.');
        error.status = 400;
        throw error;
      }

      const companySnap = await tx.get(companyRef);
      const before = companyBalance(companySnap.exists ? companySnap.data() : {});
      const valor = money(deposit.valor);
      const afterSaldo = money(before.saldo + valor);

      tx.set(companyRef, {
        empresa: deposit.empresa || '',
        responsavel: deposit.responsavel || '',
        telefoneEmpresa: deposit.telefoneEmpresa,
        saldo: afterSaldo,
        reservado: before.reservado,
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });

      tx.set(ledgerRef(deposit.telefoneEmpresa), {
        tipo: 'credito',
        origem: 'deposito_aprovado',
        depositoId: depositRef.id,
        valor,
        saldoAntes: before.saldo,
        saldoDepois: afterSaldo,
        criadoEm: admin.firestore.FieldValue.serverTimestamp()
      });

      tx.update(depositRef, {
        status: 'aprovado',
        aprovadoEm: admin.firestore.FieldValue.serverTimestamp(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      });

      result = { saldo: afterSaldo, reservado: before.reservado, disponivel: money(afterSaldo - before.reservado) };
    });

    res.json({ ok: true, ...result });
  } catch (error) {
    next(error);
  }
});

app.post('/api/admin/deposits/:depositId/reject', assertOwner, async (req, res, next) => {
  try {
    const reason = String(req.body.reason || '').trim().slice(0, 250);
    const depositRef = db.collection('depositos').doc(String(req.params.depositId || ''));
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(depositRef);
      if (!snap.exists) {
        const error = new Error('Deposito nao encontrado.');
        error.status = 404;
        throw error;
      }
      if (snap.data().status !== 'pendente') {
        const error = new Error('Deposito ja foi processado.');
        error.status = 409;
        throw error;
      }
      tx.update(depositRef, {
        status: 'recusado',
        motivoRecusa: reason || 'Recusado pelo dono',
        recusadoEm: admin.firestore.FieldValue.serverTimestamp(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      });
    });
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.post('/api/admin/deposits/:depositId/update-value', assertOwner, async (req, res, next) => {
  try {
    const newValue = money(req.body.valor);
    if (!newValue || newValue < 10 || newValue > 5000) {
      return res.status(400).json({ error: 'valor_deposito_invalido', message: 'Deposito deve ser entre R$ 10,00 e R$ 5.000,00.' });
    }
    const depositRef = db.collection('depositos').doc(String(req.params.depositId || ''));
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(depositRef);
      if (!snap.exists) {
        const error = new Error('Deposito nao encontrado.');
        error.status = 404;
        throw error;
      }
      if (snap.data().status !== 'pendente') {
        const error = new Error('So e possivel editar valor de deposito pendente.');
        error.status = 409;
        throw error;
      }
      tx.update(depositRef, {
        valor: newValue,
        valorEditadoEm: admin.firestore.FieldValue.serverTimestamp(),
        valorEditadoPor: 'dono',
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      });
    });
    res.json({ ok: true, valor: newValue });
  } catch (error) {
    next(error);
  }
});

app.post('/api/admin/deposits/:depositId/cancel-credit', assertOwner, async (req, res, next) => {
  try {
    const reason = String(req.body.reason || '').trim().slice(0, 250);
    if (!reason) return res.status(400).json({ error: 'motivo_obrigatorio', message: 'Informe o motivo para cancelar o credito.' });
    const depositRef = db.collection('depositos').doc(String(req.params.depositId || ''));
    let result = null;

    await db.runTransaction(async (tx) => {
      const depositSnap = await tx.get(depositRef);
      if (!depositSnap.exists) {
        const error = new Error('Deposito nao encontrado.');
        error.status = 404;
        throw error;
      }
      const deposit = depositSnap.data();
      if (deposit.status !== 'aprovado') {
        const error = new Error('So e possivel cancelar credito de deposito aprovado.');
        error.status = 409;
        throw error;
      }
      if (deposit.metodo === 'mercadopago') {
        const error = new Error('Para uma recarga automática, faça o estorno no Mercado Pago. A confirmação atualiza o saldo automaticamente.');
        error.status = 409;
        throw error;
      }
      const companyRef = companyRefFromPhone(deposit.telefoneEmpresa);
      if (!companyRef) {
        const error = new Error('Telefone da empresa invalido no deposito.');
        error.status = 400;
        throw error;
      }
      const companySnap = await tx.get(companyRef);
      const before = companyBalance(companySnap.exists ? companySnap.data() : {});
      const valor = money(deposit.valor);
      if (before.disponivel < valor) {
        const error = new Error('Nao da para cancelar: a empresa ja usou parte desse saldo. Ajuste manualmente pelo financeiro.');
        error.status = 409;
        throw error;
      }
      const afterSaldo = money(before.saldo - valor);
      tx.set(companyRef, {
        saldo: afterSaldo,
        reservado: before.reservado,
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      tx.set(ledgerRef(deposit.telefoneEmpresa), {
        tipo: 'debito',
        origem: 'cancelamento_credito_deposito',
        depositoId: depositRef.id,
        valor,
        motivo: reason,
        saldoAntes: before.saldo,
        saldoDepois: afterSaldo,
        reservadoAntes: before.reservado,
        reservadoDepois: before.reservado,
        criadoEm: admin.firestore.FieldValue.serverTimestamp()
      });
      tx.update(depositRef, {
        status: 'credito_cancelado',
        motivoCancelamentoCredito: reason,
        creditoCanceladoEm: admin.firestore.FieldValue.serverTimestamp(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      });
      result = { saldo: afterSaldo, reservado: before.reservado, disponivel: money(afterSaldo - before.reservado) };
    });

    res.json({ ok: true, ...result });
  } catch (error) {
    next(error);
  }
});

app.post('/api/drivers/:cpf/push-token', async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.params.cpf);
    const token = String(req.body.token || '').trim();
    if (driverCpf.length !== 11 || !token) {
      return res.status(400).json({ error: 'dados_invalidos' });
    }

    const driver = await getDriverWithProof(driverCpf, req.body);
    // O app manda o token toda vez que abre: so grava quando e novo, mudou ou tem mais de 1 dia.
    const plataforma = driverPlatform(req.body.plataforma);
    const callAlertVersion = plataforma === 'android_nativo' && req.body.callAlertVersion === 1 ? 1 : 0;
    const salvo = driver?.fcmTokens?.[token];
    if (salvo && salvo.ativo !== false && salvo.plataforma === plataforma && Number(salvo.callAlertVersion || 0) === callAlertVersion
      && Date.now() - timestampMs(salvo.atualizadoEm) < 24 * 60 * 60 * 1000) {
      callPush.remember(token, { ativo: true, plataforma: req.body.plataforma, callAlertVersion: req.body.callAlertVersion });
      return res.json({ ok: true, jaSalvo: true });
    }

    await db.collection('motoboys').doc(driverCpf).set({
      fcmTokens: {
        [token]: {
          ativo: true,
          plataforma,
          callAlertVersion: req.body.plataforma === 'android_nativo' && req.body.callAlertVersion === 1 ? 1 : 0,
          userAgent: String(req.body.userAgent || '').slice(0, 300),
          atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
        }
      },
      atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    callPush.remember(token, { ativo: true, plataforma: req.body.plataforma, callAlertVersion: req.body.callAlertVersion });
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.post('/api/drivers/:cpf/mercadopago/status', authLimiter, async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.params.cpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });

    const driver = await getDriverWithProof(driverCpf, req.body);
    const connected = !!driver?.mercadoPago?.accessToken;
    res.json({
      ok: true,
      connected,
      userId: connected ? driver.mercadoPago.userId || null : null,
      liveMode: connected ? !!driver.mercadoPago.liveMode : null,
      connectedAt: connected ? driver.mercadoPago.conectadoEm || null : null
    });
  } catch (error) {
    next(error);
  }
});

// Cria a corrida com as regras do servidor (rota e preco calculados aqui, enderecos conferidos,
// pedido repetido barrado) e chama os motoboys. Usada pelo app e pelo pedido no WhatsApp.
async function createRideRecord(ride) {
  const origemPonto = { lat: ride.origemLat, lon: ride.origemLon };
  const destinoPonto = { lat: ride.destinoLat, lon: ride.destinoLon };
  // Coleta fora da cidade: o preco conta pelo GPS a ida do motoboy ate a coleta e a volta (entrega -> coleta -> entrega).
  const pickupOutside = pickupOutsideDestinationCity(ride);
  const serverKm = await calculateRouteDistanceKm(pickupOutside ? [destinoPonto, origemPonto, destinoPonto] : [origemPonto, destinoPonto]);
  ride.km = serverKm;
  if (pickupOutside) {
    ride.coletaFora = { cidade: cidadeDeForaDoEndereco(ride.origemEncontrada, ride.origemDigitada || ride.origem), cidadeEntrega: pickupOutside };
    // Trecho da coleta ate a entrega (a trava de finalizar mede o tempo so desse trecho).
    ride.kmViagem = money(coordinateDistanceKm({ lat: Number(ride.origemLat), lon: Number(ride.origemLon) }, { lat: Number(ride.destinoLat), lon: Number(ride.destinoLon) }) * 1.2);
  }
  if (!isGpsOrigin(ride.origemDigitada || ride.origem)) {
    ensureResolvedPlaceMatches(ride.origemDigitada || ride.origem, ride.origemEncontrada || ride.origem, 'Origem da corrida');
    ensureResolvedAddressIsSpecific(ride.origemDigitada || ride.origem, ride.origemEncontrada || ride.origem, 'Origem da corrida');
  }
  ensureResolvedPlaceMatches(ride.destino, ride.destinoEncontrado || ride.destino, 'Destino da corrida');
  ensureResolvedAddressIsSpecific(ride.destino, ride.destinoEncontrado || ride.destino, 'Destino da corrida');
  ensureDistantRouteIsPlausible(ride.km, { origem: `${ride.origemEncontrada || ride.origem || ''} ${ride.origemEnderecoGps || ''} ${String(ride.cidadeOperacao || '').replace(/_/g, ' ')}` }, ride.destino, ride.destinoEncontrado);
  if (money(ride.valor) !== expectedFare(ride.km)) {
    throw Object.assign(new Error('O valor nao confere com a tabela.'), { status: 400, code: 'valor_nao_confere_com_tabela' });
  }

  const duplicateRideId = await findRecentDuplicateRide(ride);
  if (duplicateRideId) {
    return {
      rideId: duplicateRideId,
      duplicated: true,
      httpStatus: 200,
      body: {
        rideId: duplicateRideId,
        duplicated: true,
        message: 'Corrida igual ja foi enviada agora. Aguarde a resposta dos motoboys.',
        push: { sent: 0, failed: 0 },
        telegram: { sent: false, skipped: true }
      }
    };
  }

  const ref = ride.clientRequestId
    ? db.collection('corridas').doc(ride.clientRequestId)
    : db.collection('corridas').doc();
  let created = false;

  await db.runTransaction(async (tx) => {
    const existing = await tx.get(ref);
    if (existing.exists) return;

    tx.set(ref, {
      ...ride,
      status: 'pendente',
      pagamento: 'mercadopago_apos_aceite',
      criadaEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    });
    created = true;
  });

  if (!created) {
    return { rideId: ref.id, duplicated: true, httpStatus: 200, body: { rideId: ref.id, duplicated: true, push: { sent: 0, failed: 0 } } };
  }

  const push = await notifyDriversAboutRide(ref.id, ride).catch((error) => {
    console.error('driver push failed', error);
    return { sent: 0, failed: 0 };
  });
  const telegram = await notifyTelegramAboutRide(ref.id, ride).catch((error) => {
    console.error('telegram notify failed', error);
    return { sent: false, failed: true };
  });
  await saveRideDispatch(ref, push, telegram);

  return { rideId: ref.id, duplicated: false, httpStatus: 201, body: { rideId: ref.id, push: { sent: push.sent, failed: push.failed }, telegram } };
}

// WhatsApp do Brasil: tira o 55 do pais e confere DDD + celular (9 + 8 digitos) ou fixo.
function brWhatsappDigits(value) {
  const digits = onlyDigits(value);
  return (digits.length === 12 || digits.length === 13) && digits.startsWith('55') ? digits.slice(2) : digits;
}
function validBrWhatsapp(digits) {
  return /^[1-9][1-9]9\d{8}$/.test(digits) || /^[1-9][1-9]\d{8}$/.test(digits);
}

app.post('/api/rides', createRideLimiter, async (req, res, next) => {
  try {
    const ride = ridePublicData(req.body);
    ride.telefoneCliente = brWhatsappDigits(req.body?.telefoneCliente);
    ride.cidadeOperacao = inferNewRideOperatingCity(ride, req.body.cidadeOperacao);
    if (!ride.nome || !ride.origem || !ride.destino || ride.telefoneCliente.length < 10 || ride.telefoneCliente.length > 11) {
      return res.status(400).json({ error: 'preencha_nome_telefone_origem_destino' });
    }
    if (!ride.valor || ride.valor <= 0) {
      return res.status(400).json({ error: 'valor_invalido' });
    }
    if (isStandaloneDelivery(ride)) {
      // O WhatsApp de quem recebe e opcional: o codigo de entrega vai para quem pediu.
      if (!ride.itemEntrega || !ride.nomeRecebedor) {
        return res.status(400).json({
          error: 'dados_entrega_incompletos',
          message: 'Informe o que vai ser enviado e quem recebe.'
        });
      }
      if (ride.telefoneRecebedor.length < 10 || ride.telefoneRecebedor.length > 11) ride.telefoneRecebedor = '';
      ride.codigoEntrega = standaloneDeliveryCode();
      ride.tentativasCodigoEntrega = 0;
    }
    const header = String(req.header('authorization') || '');
    const customerToken = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    const customerSession = await findCustomerSession(customerToken);
    const authenticated = !!(customerSession && customerProfileComplete(customerSession.customer));
    // Conta conectada: a corrida vai sempre com o WhatsApp confirmado da conta (o campo do
    // formulario pode ter outro numero digitado ou preenchido pelo navegador).
    const accountPhone = authenticated ? onlyDigits(customerSession.customer.telefoneCliente || customerSession.customerId) : '';
    if (accountPhone.length >= 10 && accountPhone.length <= 11) ride.telefoneCliente = accountPhone;
    else if (authenticated) {
      return res.status(403).json({ error: 'telefone_cliente_divergente', message: 'Use o WhatsApp confirmado da sua conta.' });
    }
    // Numero errado (ex.: 55 na frente e faltando digito): o cliente nao receberia o aviso do motoboy.
    if (!authenticated && !validBrWhatsapp(ride.telefoneCliente)) {
      return res.status(400).json({ error: 'telefone_cliente_invalido', message: 'Esse WhatsApp parece errado. Digite DDD + número, ex.: 19 99999-9999.' });
    }
    if (CUSTOMER_REGISTRATION_ENFORCED && !authenticated) {
      const completedRides = await completedCustomerRides(ride.clienteDeviceId);
      if (completedRides >= CUSTOMER_FREE_RIDES) {
        return res.status(403).json({
          error: 'cadastro_cliente_obrigatorio',
          message: 'Você já concluiu 3 corridas. Faça seu cadastro para continuar usando a Nexus MotoJá.',
          completedRides,
          freeRideLimit: CUSTOMER_FREE_RIDES
        });
      }
    }
    if (authenticated) {
      ride.customerId = customerSession.customerId;
      ride.nome = cleanText(customerSession.customer.nome, 80) || ride.nome;
      ride.fotoCliente = validDriverPhoto(customerSession.customer.fotoCliente) || '';
      ride.clienteVerificado = true;
    }
    let created;
    try {
      created = await createRideRecord(ride);
    } catch (error) {
      if (error.code === 'valor_nao_confere_com_tabela') return res.status(400).json({ error: 'valor_nao_confere_com_tabela' });
      throw error;
    }
    res.status(created.httpStatus).json(created.body);
  } catch (error) {
    next(error);
  }
});

const rideStatusCache = new Map();
const RIDE_STATUS_CACHE_MS = 8000;

async function canReadRideTracking(req, access) {
  // Link de acompanhamento do WhatsApp (so para ver o status, nunca chat ou nota).
  const link = String(req.header('x-ride-link') || '');
  if (link && access.rideId && safeEqual(link, rideLinkToken(access.rideId))) return true;
  const deviceId = validDeviceId(req.header('x-customer-device'));
  if (deviceId && access.deviceHash && hashSecret(deviceId) === access.deviceHash) return true;
  const header = String(req.header('authorization') || '');
  if (!header.startsWith('Bearer ')) return false;
  const session = await findCustomerSession(header.slice(7).trim());
  return !!session && !!access.customerId && session.customerId === access.customerId;
}

app.get('/api/rides/:rideId/status', async (req, res, next) => {
  try {
    res.set('cache-control', 'no-store');
    const rideId = String(req.params.rideId || '');
    const cached = rideStatusCache.get(rideId);
    // Em andamento: o espelho ao vivo ja tem a corrida (sem leitura). Encerrada: guarda por mais
    // tempo, porque quase nao muda mais (so a nota e o pagamento, que limpam o guardado).
    const live = liveJobs.ready('corridas') ? liveJobs.doc('corridas', rideId) : null;
    const cacheMs = cached && ['pendente', 'aceita', 'retirada'].includes(cached.payload?.status) ? RIDE_STATUS_CACHE_MS : 30000;
    if (!live && cached && (Date.now() - cached.at) < cacheMs) {
      if (!await canReadRideTracking(req, cached.access)) return res.status(403).json({ error: 'acompanhamento_nao_autorizado' });
      return res.json({ ...withLiveLocation(cached.payload, `corridas/${rideId}`), agoraMs: Date.now() });
    }
    const doc = live || await db.collection('corridas').doc(rideId).get();
    if (!doc.exists) return res.status(404).json({ error: 'corrida_nao_encontrada' });
    const ride = doc.data() || {};
    const access = { deviceHash: ride.clienteDeviceId ? hashSecret(ride.clienteDeviceId) : '', customerId: ride.customerId || '', rideId: doc.id };
    if (!await canReadRideTracking(req, access)) return res.status(403).json({ error: 'acompanhamento_nao_autorizado' });
    res.set('cache-control', 'no-store');
    const payload = {
      ok: true,
      rideId: doc.id,
      status: ride.status || '',
      criadaEmMs: timestampMs(ride.criadaEm),
      expiradaEmMs: timestampMs(ride.expiradaEm),
      aceitaEmMs: timestampMs(ride.aceitaEm),
      motoboy: ride.motoboy || '',
      motoboyFoto: validDriverPhoto(ride.motoboyFoto) || '',
      valor: money(ride.valor),
      chatUltimaEmMs: Number(ride.chatUltimaEmMs || 0),
      chatUltimoAutor: ride.chatUltimoAutor || '',
      finalizadaEmMs: timestampMs(ride.finalizadaEm),
      // Procurando motoboy desde: a criacao ou a ultima vez que voltou a procurar.
      buscaDesdeMs: Math.max(timestampMs(ride.criadaEm), timestampMs(ride.reabertaEm)),
      // Fim da chamada pelo relogio do servidor (o app nao depende do relogio do celular).
      expiraEmMs: Math.max(timestampMs(ride.criadaEm), timestampMs(ride.reabertaEm)) + RIDE_EXPIRE_MS,
      motoboyChegou: !!ride.motoboyChegouEm,
      motoboyChegouEmMs: rideArrivalMs(ride),
      esperaAteMs: waitCancelState(ride, rideArrivalMs(ride)).liberaEmMs,
      cancelarMotoboyEmMs: lateCancelState(ride, timestampMs(ride.aceitaEm)).liberaEmMs,
      podeCancelarMotoboy: lateCancelState(ride, timestampMs(ride.aceitaEm)).pode,
      avaliacaoNota: Number(ride.avaliacao?.nota || 0),
      podeAvaliar: !ratingBlocker(ride, timestampMs(ride.finalizadaEm)),
      origem: ride.origem || '',
      origemLat: Number(ride.origemLat || 0),
      origemLon: Number(ride.origemLon || 0),
      destino: ride.destino || '',
      destinoLat: Number(ride.destinoLat || 0),
      destinoLon: Number(ride.destinoLon || 0),
      km: Number(ride.km || 0),
      cidadeOperacao: ride.cidadeOperacao || '',
      clienteAvisado: !!ride.clienteAvisadoEm,
      modalidade: ride.modalidade || 'corrida',
      ...(isStandaloneDelivery(ride) ? {
        itemEntrega: ride.itemEntrega || '',
        nomeRecebedor: ride.nomeRecebedor || '',
        codigoEntrega: ride.codigoEntrega || ''
      } : ride.status === 'aceita' && ride.codigoChegada ? { codigoChegada: ride.codigoChegada } : {}),
      rastreamentoAtivo: ride.rastreamentoAtivo === true,
      motoboyLocalizacao: ride.rastreamentoAtivo === true && ride.status === 'aceita'
        ? serializeFirestore(ride.motoboyLocalizacao || null)
        : null,
      pagamento: ride.pagamento ? {
        status: ride.pagamento.status || '',
        initPoint: ride.pagamento.initPoint || '',
        metodo: ride.pagamento.metodo || '',
        cartaoFinal: ride.pagamento.metodo === 'cartao_app' ? String(ride.pagamento.cartaoFinal || '') : ''
      } : null
    };
    rideStatusCache.set(rideId, { at: Date.now(), payload, access });
    if (rideStatusCache.size > 200) {
      const now = Date.now();
      for (const [k, v] of rideStatusCache.entries()) {
        if (now - v.at > 60000) rideStatusCache.delete(k);
      }
    }
    res.json({ ...withLiveLocation(payload, `corridas/${rideId}`), agoraMs: Date.now() });
  } catch (error) {
    next(error);
  }
});

// Chat da corrida dentro do app (como no 99): cliente e motoboy conversam sem
// trocar WhatsApp. Telefones e links digitados na conversa sao escondidos.
const RIDE_CHAT_MAX = 500;
const rideChatRate = new Map();

function maskChatText(value) {
  return cleanText(value, RIDE_CHAT_MAX)
    .replace(/(?:https?:\/\/|www\.)\S+|\b(?:wa\.me|api\.whatsapp\.com|chat\.whatsapp\.com|instagram\.com|t\.me)\/?\S*/gi, '[link oculto]')
    .replace(/(?:\+?\d[\s().-]*){8,}/g, (match) => (match.replace(/\D/g, '').length >= 8 ? '[número oculto] ' : match))
    .replace(/[^\S\n]{2,}/g, ' ')
    .trim();
}

function rideChatAllowed(key) {
  const now = Date.now();
  const recent = (rideChatRate.get(key) || []).filter((at) => now - at < 60000);
  if (recent.length >= 20) return false;
  recent.push(now);
  rideChatRate.set(key, recent);
  if (rideChatRate.size > 2000) rideChatRate.delete(rideChatRate.keys().next().value);
  return true;
}

// Identifica quem esta no chat: o motoboy da corrida (prova do motoboy) ou o cliente
// que pediu (mesmo aparelho ou mesma conta).
async function rideChatParticipant(req, ride) {
  const driverCpf = onlyDigits(req.body?.driverCpf);
  if (driverCpf) {
    await getDriverWithProof(driverCpf, req.body);
    return onlyDigits(ride.motoboyCpf) === driverCpf ? 'motoboy' : '';
  }
  const access = { deviceHash: ride.clienteDeviceId ? hashSecret(ride.clienteDeviceId) : '', customerId: ride.customerId || '' };
  return await canReadRideTracking(req, access) ? 'cliente' : '';
}

function rideChatOpen(ride = {}) {
  if (ride.status === 'aceita') return true;
  const closedAt = timestampMs(ride.finalizadaEm || ride.canceladoEm || ride.atualizadaEm);
  return ['finalizada', 'cancelada'].includes(ride.status) && closedAt && Date.now() - closedAt < 2 * 60 * 60 * 1000;
}

// Economia do banco: o chat confere a cada 4 s. Corrida em andamento sai do espelho ao vivo
// (sem leitura); encerrada (chat so de leitura) fica guardada por 1 min. As mensagens so sao
// buscadas quando a corrida marca uma mensagem mais nova (chatUltimaEmMs).
const chatRideCache = new Map();
async function chatJob(collectionName, id) {
  const live = liveJobs.ready(collectionName) ? liveJobs.doc(collectionName, id) : null;
  if (live) return { at: Date.now(), exists: true, ride: live.data() || {} };
  const key = `${collectionName}/${id}`;
  const cached = chatRideCache.get(key);
  const active = ['aceita', 'retirada'].includes(cached?.ride?.status);
  if (cached && Date.now() - cached.at < (active ? 4000 : 60000)) return cached;
  const snap = await db.collection(collectionName).doc(id).get();
  const entry = { at: Date.now(), exists: snap.exists, ride: snap.data() || {} };
  chatRideCache.set(key, entry);
  if (chatRideCache.size > 500) chatRideCache.delete(chatRideCache.keys().next().value);
  return entry;
}
async function chatRide(rideId) {
  return chatJob('corridas', rideId);
}

app.post('/api/rides/:rideId/chat/send', rideChatLimiter, async (req, res, next) => {
  try {
    const rideRef = db.collection('corridas').doc(String(req.params.rideId || ''));
    const snap = await rideRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'corrida_nao_encontrada' });
    const ride = snap.data() || {};
    const autor = await rideChatParticipant(req, ride);
    if (!autor) return res.status(403).json({ error: 'chat_nao_autorizado', message: 'Este chat e so do cliente e do motoboy desta corrida.' });
    if (ride.status !== 'aceita') return res.status(409).json({ error: 'chat_encerrado', message: 'O chat fica aberto so enquanto a corrida esta em andamento.' });
    const texto = maskChatText(req.body?.texto);
    if (!texto) return res.status(400).json({ error: 'mensagem_vazia', message: 'Digite uma mensagem.' });
    if (!rideChatAllowed(`${rideRef.id}:${autor}`)) return res.status(429).json({ error: 'muitas_mensagens', message: 'Aguarde um pouco antes de mandar outra mensagem.' });
    const criadoEmMs = Date.now();
    const messageRef = rideRef.collection('chat').doc();
    const batch = db.batch();
    batch.set(messageRef, { autor, texto, criadoEmMs, criadoEm: admin.firestore.FieldValue.serverTimestamp() });
    batch.set(rideRef, { chatUltimaEmMs: criadoEmMs, chatUltimoAutor: autor, chatTotal: admin.firestore.FieldValue.increment(1) }, { merge: true });
    await batch.commit();
    rideStatusCache.delete(rideRef.id);
    chatRideCache.delete(`corridas/${rideRef.id}`);
    return res.json({ ok: true, mensagem: { id: messageRef.id, autor, texto, criadoEmMs } });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/rides/:rideId/chat/list', rideChatLimiter, async (req, res, next) => {
  try {
    const rideRef = db.collection('corridas').doc(String(req.params.rideId || ''));
    const snap = await chatRide(rideRef.id);
    if (!snap.exists) return res.status(404).json({ error: 'corrida_nao_encontrada' });
    const ride = snap.ride;
    const voce = await rideChatParticipant(req, ride);
    if (!voce) return res.status(403).json({ error: 'chat_nao_autorizado', message: 'Este chat e so do cliente e do motoboy desta corrida.' });
    if (!rideChatOpen(ride)) return res.json({ ok: true, voce, aberto: false, mensagens: [] });
    const depois = Math.max(0, Number(req.body?.depoisDeMs || 0));
    const outro = voce === 'cliente' ? { nome: ride.motoboy || 'Motoboy' } : { nome: ride.nome || 'Cliente' };
    // Nada novo desde a ultima conferida: responde sem ler as mensagens no banco.
    if (depois && Number(ride.chatUltimaEmMs || 0) <= depois) return res.json({ ok: true, voce, aberto: ride.status === 'aceita', mensagens: [], outro });
    const query = depois ? rideRef.collection('chat').where('criadoEmMs', '>', depois) : rideRef.collection('chat');
    const messages = await query.limit(200).get();
    const mensagens = messages.docs
      .map((doc) => ({ id: doc.id, autor: doc.data().autor, texto: doc.data().texto, criadoEmMs: Number(doc.data().criadoEmMs || 0) }))
      .sort((a, b) => a.criadoEmMs - b.criadoEmMs);
    return res.json({ ok: true, voce, aberto: ride.status === 'aceita', mensagens,
      outro: voce === 'cliente' ? { nome: ride.motoboy || 'Motoboy' } : { nome: ride.nome || 'Cliente' } });
  } catch (error) {
    return next(error);
  }
});

// ---------- Ligacao de voz pelo app (cliente <-> motoboy) ----------
// O audio vai direto entre os celulares (WebRTC). Ninguem ve o numero do outro.
// TURN (opcional, para redes que bloqueiam conexao direta): TURN_URLS, TURN_USERNAME, TURN_CREDENTIAL.
const rideCalls = createCallStore({ randomId: () => crypto.randomBytes(8).toString('hex') });
const CALL_TOKEN_SECRET = crypto.randomBytes(24).toString('hex');
const CALL_TOKEN_MS = 3 * 60 * 60 * 1000;

function callIceServers() {
  const servers = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  const turn = String(process.env.TURN_URLS || '').split(',').map((url) => url.trim()).filter((url) => /^turns?:/.test(url));
  if (turn.length) servers.push({ urls: turn, username: process.env.TURN_USERNAME || '', credential: process.env.TURN_CREDENTIAL || '' });
  return servers;
}

// Ficha curta para conferir a ligacao a cada 2 s sem ler o banco toda vez.
function callToken(rideId, role) {
  const exp = Date.now() + CALL_TOKEN_MS;
  const sig = crypto.createHmac('sha256', CALL_TOKEN_SECRET).update(`${rideId}|${role}|${exp}`).digest('hex').slice(0, 32);
  return `${role}.${exp}.${sig}`;
}

function callTokenRole(rideId, token, roles = ['cliente', 'motoboy']) {
  const [role, exp, sig] = String(token || '').split('.');
  if (!roles.includes(role) || !(Number(exp) > Date.now()) || !/^[a-f0-9]{32}$/.test(sig || '')) return '';
  const expected = crypto.createHmac('sha256', CALL_TOKEN_SECRET).update(`${rideId}|${role}|${exp}`).digest('hex').slice(0, 32);
  return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected)) ? role : '';
}

async function rideCallContext(req, { requireActive = false } = {}) {
  const rideId = String(req.params.rideId || '').slice(0, 120);
  const viaToken = !requireActive && callTokenRole(rideId, req.body?.callToken);
  if (viaToken) return { rideId, role: viaToken, ride: null };
  const snap = await db.collection('corridas').doc(rideId).get();
  if (!snap.exists) throw Object.assign(new Error('Corrida nao encontrada.'), { status: 404, code: 'corrida_nao_encontrada' });
  const ride = snap.data() || {};
  const role = await rideChatParticipant(req, ride);
  if (!role) throw Object.assign(new Error('A ligacao e so entre o cliente e o motoboy desta corrida.'), { status: 403, code: 'ligacao_nao_autorizada' });
  if (requireActive && ride.status !== 'aceita') throw Object.assign(new Error('A ligacao pelo app funciona so enquanto a corrida esta em andamento.'), { status: 409, code: 'corrida_nao_ativa' });
  return { rideId, role, ride };
}

// Aviso no celular de quem vai receber a ligacao (app fechado ou em segundo plano).
async function notifyIncomingCall(ride, from) {
  const tokens = [];
  const nativos = [];
  if (from === 'cliente' && onlyDigits(ride.motoboyCpf).length === 11) {
    const driver = await db.collection('motoboys').doc(onlyDigits(ride.motoboyCpf)).get();
    // App Android novo: push so com dados faz o celular tocar como ligacao ate atender.
    Object.entries(driver.data()?.fcmTokens || {}).forEach(([token, info]) => { if (info?.ativo !== false) (info?.plataforma === 'android_nativo' ? nativos : tokens).push(token); });
  } else if (from === 'motoboy' && ride.customerId) {
    const customer = await db.collection('clientes').doc(String(ride.customerId)).get();
    Object.entries(customer.data()?.fcmTokens || {}).forEach(([token, info]) => { if (info?.ativo !== false) tokens.push(token); });
  }
  const nome = from === 'cliente' ? (ride.nome || 'Cliente') : (ride.motoboy || 'Seu motoboy');
  if (nativos.length) {
    await admin.messaging().sendEachForMulticast({ tokens: nativos.slice(0, 20), android: { priority: 'high', ttl: CALL_RING_MS },
      data: { tipo: 'ligacao_app', servico: 'corrida', rideId: String(ride.id || ''), title: `📞 ${nome} está te ligando`, body: 'Ligação pelo app MotoJá. Toque para atender.', expiresAtMs: String(Date.now() + CALL_RING_MS) } })
      .catch((error) => console.error('call push failed', error?.message));
  }
  if (!tokens.length) return;
  await admin.messaging().sendEachForMulticast({
    tokens: tokens.slice(0, 20),
    notification: { title: `📞 ${nome} está te ligando pelo app`, body: 'Abra o MotoJá para atender.' },
    android: { priority: 'high', ttl: 45000, notification: { channelId: 'chamadas', tag: 'ligacao' } },
    apns: iosAlert(`ligacao_${ride.id || ''}`),
    webpush: { headers: { Urgency: 'high', TTL: '45' }, fcmOptions: { link: appUrl(from === 'cliente' ? '/motoboy.html' : '/index.html') } },
    data: { tipo: 'ligacao_app', rideId: String(ride.id || '') }
  }).catch((error) => console.error('call push failed', error?.message));
}

app.get('/api/call-config', (_req, res) => res.json({ ok: true, iceServers: callIceServers() }));

app.post('/api/rides/:rideId/call/start', rideChatLimiter, async (req, res, next) => {
  try {
    const { rideId, role, ride } = await rideCallContext(req, { requireActive: true });
    const call = rideCalls.start(rideId, role, req.body?.offer);
    notifyIncomingCall({ ...ride, id: rideId }, role).catch(() => {});
    res.set('cache-control', 'no-store');
    return res.json({ ok: true, call: rideCalls.view(rideId, role), callToken: callToken(rideId, role) });
  } catch (error) { return next(error); }
});

app.post('/api/rides/:rideId/call/state', rideChatLimiter, async (req, res, next) => {
  try {
    const { rideId, role } = await rideCallContext(req);
    res.set('cache-control', 'no-store');
    return res.json({ ok: true, voce: role, call: rideCalls.view(rideId, role), callToken: req.body?.callToken && callTokenRole(rideId, req.body.callToken) ? req.body.callToken : callToken(rideId, role) });
  } catch (error) { return next(error); }
});

app.post('/api/rides/:rideId/call/answer', rideChatLimiter, async (req, res, next) => {
  try {
    const { rideId, role } = await rideCallContext(req);
    rideCalls.answer(rideId, role, String(req.body?.callId || ''), req.body?.answer);
    return res.json({ ok: true, call: rideCalls.view(rideId, role) });
  } catch (error) { return next(error); }
});

app.post('/api/rides/:rideId/call/end', rideChatLimiter, async (req, res, next) => {
  try {
    const { rideId, role } = await rideCallContext(req);
    rideCalls.end(rideId, role, String(req.body?.callId || ''), String(req.body?.motivo || ''));
    return res.json({ ok: true, call: rideCalls.view(rideId, role) });
  } catch (error) { return next(error); }
});

// ---------- Ligacao de voz pelo app na entrega (loja <-> motoboy) ----------
// Mesmo jeito da corrida. Quando o motoboy liga, o painel da loja toca na hora (socket)
// e tambem confere a cada poucos segundos (sem ler o banco), caso o socket tenha caido.
const DELIVERY_CALL_ROLES = ['empresa', 'motoboy'];
const deliveryCalls = createCallStore({ randomId: () => crypto.randomBytes(8).toString('hex'), roles: DELIVERY_CALL_ROLES });
const deliveryCallKey = (deliveryId) => `entrega:${deliveryId}`;

async function deliveryCallContext(req, { requireActive = false } = {}) {
  const deliveryId = String(req.params.deliveryId || '').slice(0, 120);
  const viaToken = !requireActive && callTokenRole(deliveryCallKey(deliveryId), req.body?.callToken, DELIVERY_CALL_ROLES);
  if (viaToken) return { deliveryId, role: viaToken, delivery: null };
  const snap = await db.collection('entregas').doc(deliveryId).get();
  if (!snap.exists) throw Object.assign(new Error('Entrega nao encontrada.'), { status: 404, code: 'entrega_nao_encontrada' });
  const delivery = snap.data() || {};
  const role = await deliveryChatParticipant(req, delivery);
  if (!role) throw Object.assign(new Error('A ligacao e so entre a loja e o motoboy desta entrega.'), { status: 403, code: 'ligacao_nao_autorizada' });
  if (requireActive && !['aceita', 'retirada'].includes(delivery.status)) throw Object.assign(new Error('A ligacao pelo app funciona so enquanto a entrega esta em andamento.'), { status: 409, code: 'entrega_nao_ativa' });
  return { deliveryId, role, delivery };
}

// Quem recebe a ligacao fica sabendo na hora: a loja pelo painel aberto; o motoboy pelo push
// (no app Android novo, o push sem "notification" faz o celular tocar ate atender ou desistir).
async function notifyIncomingDeliveryCall(delivery, deliveryId, from, call) {
  if (from === 'motoboy') {
    const companyId = onlyDigits(deliveryCompanyId(delivery));
    if (companyId) io.to(`company:${companyId}`).emit('delivery:call', { deliveryId, callId: call.id, motoboy: delivery.motoboy || 'Motoboy' });
    return;
  }
  const cpf = onlyDigits(delivery.motoboyCpf);
  if (cpf.length !== 11) return;
  const driver = await db.collection('motoboys').doc(cpf).get();
  const nativos = [];
  const web = [];
  Object.entries(driver.data()?.fcmTokens || {}).forEach(([token, info]) => {
    if (info?.ativo === false) return;
    (info?.plataforma === 'android_nativo' ? nativos : web).push(token);
  });
  const nome = delivery.empresa || 'A loja';
  const title = `📞 ${nome} está te ligando`;
  const body = 'Ligação pelo app MotoJá. Toque para atender.';
  const data = { tipo: 'ligacao_app', servico: 'entrega', deliveryId, callId: String(call.id), title, body, expiresAtMs: String(Date.now() + CALL_RING_MS) };
  const envios = [];
  if (nativos.length) envios.push(admin.messaging().sendEachForMulticast({ tokens: nativos.slice(0, 20), android: { priority: 'high', ttl: CALL_RING_MS }, data }));
  if (web.length) envios.push(admin.messaging().sendEachForMulticast({
    tokens: web.slice(0, 20),
    notification: { title, body },
    android: { priority: 'high', ttl: CALL_RING_MS, notification: { channelId: 'chamadas', tag: 'ligacao' } },
    apns: iosAlert(`ligacao_${deliveryId}`),
    webpush: { headers: { Urgency: 'high', TTL: String(Math.round(CALL_RING_MS / 1000)) }, fcmOptions: { link: appUrl('/motoboy.html') } },
    data
  }));
  await Promise.all(envios.map((envio) => envio.catch((error) => console.error('delivery call push failed', error?.message))));
}

app.post('/api/deliveries/:deliveryId/call/start', rideChatLimiter, async (req, res, next) => {
  try {
    const { deliveryId, role, delivery } = await deliveryCallContext(req, { requireActive: true });
    const call = deliveryCalls.start(deliveryId, role, req.body?.offer, {
      companyId: onlyDigits(deliveryCompanyId(delivery)), motoboy: cleanText(delivery.motoboy || '', 80), empresa: cleanText(delivery.empresa || '', 80)
    });
    notifyIncomingDeliveryCall(delivery, deliveryId, role, call).catch(() => {});
    res.set('cache-control', 'no-store');
    return res.json({ ok: true, call: deliveryCalls.view(deliveryId, role), callToken: callToken(deliveryCallKey(deliveryId), role) });
  } catch (error) { return next(error); }
});

app.post('/api/deliveries/:deliveryId/call/state', rideChatLimiter, async (req, res, next) => {
  try {
    const { deliveryId, role, delivery } = await deliveryCallContext(req);
    const key = deliveryCallKey(deliveryId);
    res.set('cache-control', 'no-store');
    return res.json({ ok: true, voce: role, call: deliveryCalls.view(deliveryId, role),
      // Entrega ja encerrada: o app para de conferir ligacao nela.
      ...(delivery && !['aceita', 'retirada'].includes(delivery.status) ? { encerrada: true } : {}),
      callToken: req.body?.callToken && callTokenRole(key, req.body.callToken, DELIVERY_CALL_ROLES) ? req.body.callToken : callToken(key, role) });
  } catch (error) { return next(error); }
});

app.post('/api/deliveries/:deliveryId/call/answer', rideChatLimiter, async (req, res, next) => {
  try {
    const { deliveryId, role } = await deliveryCallContext(req);
    deliveryCalls.answer(deliveryId, role, String(req.body?.callId || ''), req.body?.answer);
    return res.json({ ok: true, call: deliveryCalls.view(deliveryId, role) });
  } catch (error) { return next(error); }
});

app.post('/api/deliveries/:deliveryId/call/end', rideChatLimiter, async (req, res, next) => {
  try {
    const { deliveryId, role } = await deliveryCallContext(req);
    deliveryCalls.end(deliveryId, role, String(req.body?.callId || ''), String(req.body?.motivo || ''));
    return res.json({ ok: true, call: deliveryCalls.view(deliveryId, role) });
  } catch (error) { return next(error); }
});

// Painel da loja: ligacoes de motoboy tocando agora (reserva do socket). A primeira conferida
// usa a sessao da loja; as proximas usam uma ficha curta, sem ler o banco.
function companyCallPollToken(companyId) {
  const exp = Date.now() + CALL_TOKEN_MS;
  const sig = crypto.createHmac('sha256', CALL_TOKEN_SECRET).update(`empresa-ligacoes|${companyId}|${exp}`).digest('hex').slice(0, 32);
  return `${companyId}.${exp}.${sig}`;
}
function companyFromCallPollToken(token) {
  const [companyId, exp, sig] = String(token || '').split('.');
  if (!/^\d{10,14}$/.test(companyId || '') || !(Number(exp) > Date.now()) || !/^[a-f0-9]{32}$/.test(sig || '')) return '';
  const expected = crypto.createHmac('sha256', CALL_TOKEN_SECRET).update(`empresa-ligacoes|${companyId}|${exp}`).digest('hex').slice(0, 32);
  return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected)) ? companyId : '';
}

app.post('/api/companies/me/calls', rideChatLimiter, async (req, res, next) => {
  try {
    let companyId = companyFromCallPollToken(req.body?.pollToken);
    let pollToken = req.body?.pollToken;
    if (!companyId) {
      const header = String(req.header('authorization') || '');
      const session = await findCompanySession(header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '');
      if (!session) return res.status(401).json({ error: 'sessao_invalida' });
      companyId = onlyDigits(session.companyId);
      pollToken = companyCallPollToken(companyId);
    }
    const ligacoes = deliveryCalls.ringing((call) => call.to === 'empresa' && call.meta?.companyId === companyId)
      .map((call) => ({ deliveryId: call.key, callId: call.id, motoboy: call.meta?.motoboy || 'Motoboy' }));
    res.set('cache-control', 'no-store');
    return res.json({ ok: true, ligacoes, pollToken });
  } catch (error) { return next(error); }
});

// Avaliacao do motoboy pelo cliente depois da corrida (uma por corrida, ate 7 dias).
app.get('/api/ratings/tags', (_req, res) => res.json({ ok: true, tags: RATING_TAGS }));

app.post('/api/rides/:rideId/rating', createRideLimiter, async (req, res, next) => {
  try {
    const rideRef = db.collection('corridas').doc(String(req.params.rideId || ''));
    const first = await rideRef.get();
    if (!first.exists) return res.status(404).json({ error: 'corrida_nao_encontrada' });
    const firstRide = first.data() || {};
    const access = { deviceHash: firstRide.clienteDeviceId ? hashSecret(firstRide.clienteDeviceId) : '', customerId: firstRide.customerId || '' };
    if (!await canReadRideTracking(req, access)) return res.status(403).json({ error: 'avaliacao_nao_autorizada', message: 'Só quem pediu a corrida pode avaliar.' });
    const { nota, tags, comentario } = parseRating(req.body, maskChatText);
    const criadoEmMs = Date.now();
    let saved = null;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(rideRef);
      const ride = snap.data() || {};
      const blocker = ratingBlocker(ride, timestampMs(ride.finalizadaEm), criadoEmMs);
      if (blocker) throw blocker;
      const cpf = onlyDigits(ride.motoboyCpf);
      const avaliacao = { nota, tags, comentario, criadoEmMs };
      const inc = admin.firestore.FieldValue.increment;
      tx.set(rideRef, { avaliacao }, { merge: true });
      // Copia para o dono (com nome do cliente) e para o motoboy (sem dados do cliente).
      tx.set(db.collection('avaliacoesMotoboy').doc(rideRef.id), {
        ...avaliacao, rideId: rideRef.id, motoboyCpf: cpf, motoboy: ride.motoboy || '', clienteNome: cleanText(ride.nome || 'Cliente', 80),
        cidadeOperacao: ride.cidadeOperacao || '', modalidade: ride.modalidade || 'corrida'
      });
      tx.set(db.collection('motoboys').doc(cpf).collection('avaliacoes').doc(rideRef.id), avaliacao);
      tx.set(db.collection('motoboys').doc(cpf), { notaSoma: inc(nota), notaQtd: inc(1), notaDist: { [nota]: inc(1) }, notaUltimaEmMs: criadoEmMs }, { merge: true });
      saved = avaliacao;
    });
    rideStatusCache.delete(rideRef.id);
    adminStateCache = null;
    return res.json({ ok: true, avaliacao: { nota: saved.nota } });
  } catch (error) {
    return next(error);
  }
});

// Motoboy ve a propria media e as ultimas avaliacoes (sem nome do cliente).
app.post('/api/drivers/:cpf/ratings', async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.params.cpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    // Economia do banco: a media vem do cadastro guardado (cai quando muda) e os comentarios
    // ficam guardados ate chegar avaliacao nova (antes: 31 leituras a cada vez que abria o app).
    const driver = await getDriverWithProof(driverCpf, req.body);
    let saved = driverRatingsCache.get(driverCpf);
    if (!saved || Date.now() - saved.at > 6 * 60 * 60 * 1000) {
      const recent = await db.collection('motoboys').doc(driverCpf).collection('avaliacoes').orderBy('criadoEmMs', 'desc').limit(30).get();
      saved = { at: Date.now(), recentes: recent.docs.map((doc) => driverRatingView(doc.data() || {})) };
      driverRatingsCache.set(driverCpf, saved);
      if (driverRatingsCache.size > 2000) driverRatingsCache.delete(driverRatingsCache.keys().next().value);
    }
    return res.json({ ok: true, ...ratingSummary(driver || {}), recentes: saved.recentes });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/rides/:rideId/renew', createRideLimiter, async (req, res, next) => {
  try {
    const telefoneCliente = onlyDigits(req.body.telefoneCliente);
    if (telefoneCliente.length < 10 || telefoneCliente.length > 11) {
      return res.status(400).json({ error: 'telefone_cliente_obrigatorio' });
    }
    const ref = db.collection('corridas').doc(String(req.params.rideId || ''));
    let renewedRide = null;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        const error = new Error('Corrida nao encontrada.');
        error.status = 404;
        error.code = 'corrida_nao_encontrada';
        throw error;
      }
      const ride = snap.data() || {};
      if (onlyDigits(ride.telefoneCliente) !== telefoneCliente) {
        const error = new Error('Telefone nao confere com o pedido.');
        error.status = 403;
        error.code = 'telefone_nao_confere';
        throw error;
      }
      if (!['pendente', 'expirada'].includes(ride.status)) {
        const error = new Error('Essa corrida nao pode ser renovada agora.');
        error.status = 409;
        error.code = 'corrida_nao_renovavel';
        throw error;
      }
      renewedRide = { ...ride, status: 'pendente' };
      tx.update(ref, {
        status: 'pendente',
        renovacoes: Number(ride.renovacoes || 0) + 1,
        expiradaEm: null,
        renovadaEm: admin.firestore.FieldValue.serverTimestamp(),
        criadaEm: admin.firestore.FieldValue.serverTimestamp(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      });
    });
    const telegram = await notifyTelegramAboutRide(ref.id, renewedRide).catch((error) => {
      console.error('telegram renew notify failed', error);
      return { sent: false, failed: true };
    });
    res.json({ ok: true, rideId: ref.id, telegram });
  } catch (error) {
    next(error);
  }
});

app.post('/api/rides/:rideId/client-cancel', async (req, res, next) => {
  try {
    const telefoneCliente = onlyDigits(req.body.telefoneCliente);
    if (telefoneCliente.length < 10 || telefoneCliente.length > 11) {
      return res.status(400).json({ error: 'telefone_cliente_obrigatorio' });
    }
    const ref = db.collection('corridas').doc(String(req.params.rideId || ''));
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        const error = new Error('Corrida nao encontrada.');
        error.status = 404;
        error.code = 'corrida_nao_encontrada';
        throw error;
      }
      const ride = snap.data() || {};
      if (onlyDigits(ride.telefoneCliente) !== telefoneCliente) {
        const error = new Error('Telefone nao confere com o pedido.');
        error.status = 403;
        error.code = 'telefone_nao_confere';
        throw error;
      }
      if (!['pendente', 'expirada'].includes(ride.status)) {
        const error = new Error('Essa corrida ja foi aceita por um motoboy e nao pode ser cancelada por aqui.');
        error.status = 409;
        error.code = 'corrida_ja_aceita';
        error.currentStatus = ride.status || '';
        error.motoboy = ride.motoboy || '';
        throw error;
      }
      tx.update(ref, {
        status: 'cancelada',
        canceladoPor: 'Cliente',
        motivoCancelamento: 'Cliente cancelou depois da espera',
        canceladoEm: admin.firestore.FieldValue.serverTimestamp(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      });
    });
    res.json({ ok: true, rideId: ref.id });
  } catch (error) {
    next(error);
  }
});

// Motoboy avisa pelo app que chegou ao local de embarque.
app.post('/api/rides/:rideId/arrived', async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.body.driverCpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    await getDriverWithProof(driverCpf, req.body);
    const ref = db.collection('corridas').doc(String(req.params.rideId || ''));
    const marked = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const ride = snap.data() || {};
      if (!snap.exists || onlyDigits(ride.motoboyCpf) !== driverCpf || ride.status !== 'aceita') return false;
      if (!ride.motoboyChegouEm) tx.update(ref, { motoboyChegouEm: admin.firestore.FieldValue.serverTimestamp(), motoboyChegouEmMs: Date.now(), motoboyChegouPor: 'motoboy', atualizadaEm: admin.firestore.FieldValue.serverTimestamp() });
      return true;
    });
    if (!marked) return res.status(409).json({ error: 'corrida_nao_e_sua', message: 'Esta corrida nao esta mais com voce.' });
    rideStatusCache.delete(ref.id);
    const fresh = (await ref.get()).data() || {};
    return res.json({ ok: true, chegouEmMs: rideArrivalMs(fresh) });
  } catch (error) {
    return next(error);
  }
});

// Cliente cancela o motoboy que passou de 15 minutos sem chegar: chama outro
// (a corrida volta a tocar para todos) ou cancela a corrida.
app.post('/api/rides/:rideId/late-cancel', createRideLimiter, async (req, res, next) => {
  try {
    const acao = req.body?.acao === 'cancelar' ? 'cancelar' : 'trocar';
    const ref = db.collection('corridas').doc(String(req.params.rideId || ''));
    const first = await ref.get();
    if (!first.exists) return res.status(404).json({ error: 'corrida_nao_encontrada' });
    const firstRide = first.data() || {};
    const access = { deviceHash: firstRide.clienteDeviceId ? hashSecret(firstRide.clienteDeviceId) : '', customerId: firstRide.customerId || '' };
    if (!await canReadRideTracking(req, access)) return res.status(403).json({ error: 'cancelamento_nao_autorizado', message: 'Só quem pediu a corrida pode cancelar o motoboy.' });
    let previous = null;
    let updated = null;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const ride = snap.data() || {};
      const acceptedAt = timestampMs(ride.aceitaEm);
      const blocker = lateCancelBlocker(ride, acceptedAt);
      if (blocker) throw blocker;
      previous = ride;
      const motoboy = cleanText(ride.motoboy || '', 80);
      const historico = [...(Array.isArray(ride.reaberturas) ? ride.reaberturas : []), {
        motoboy, motoboyCpf: ride.motoboyCpf || '', motoboyTelefone: ride.motoboyTelefone || '',
        aceitaEmMs: acceptedAt, reabertaEmMs: Date.now(), motivo: 'cliente_cancelou_atraso'
      }].slice(-10);
      const changes = acao === 'cancelar'
        ? { status: 'cancelada', canceladoPor: 'Cliente', motivoCancelamento: `Motoboy${motoboy ? ` ${motoboy}` : ''} passou de 15 minutos sem chegar`,
          canceladoEm: admin.firestore.FieldValue.serverTimestamp(), rastreamentoAtivo: false, reaberturas: historico }
        : { status: 'pendente', motoboy: '', motoboyCpf: '', motoboyCnh: '', motoboyTelefone: '', motoboyFoto: admin.firestore.FieldValue.delete(),
          pagamento: admin.firestore.FieldValue.delete(), aceitaEm: null, clienteAvisadoEm: admin.firestore.FieldValue.delete(),
          rastreamentoAtivo: false, motoboyLocalizacao: admin.firestore.FieldValue.delete(), localizacaoAtualizadaEm: admin.firestore.FieldValue.delete(),
          reabertaEm: admin.firestore.FieldValue.serverTimestamp(), motivoReabertura: `Cliente cancelou o motoboy ${motoboy || 'sem nome'}: passou de 15 minutos sem chegar`,
          reaberturas: historico };
      tx.update(ref, { ...changes, atualizadaEm: admin.firestore.FieldValue.serverTimestamp() });
      tx.set(db.collection('motoboys').doc(onlyDigits(ride.motoboyCpf)), { cancelamentosPorAtraso: admin.firestore.FieldValue.increment(1), ultimoCancelamentoPorAtrasoEmMs: Date.now() }, { merge: true });
      updated = { ...ride, status: changes.status, motoboy: '', motoboyCpf: '' };
    });
    rideStatusCache.delete(ref.id);
    adminStateCache = null;
    driverAvailability.job('rides', ref.id, acao === 'cancelar' ? 'cancelada' : 'pendente');
    driverAvailabilitySocket.publishAll();
    emitSupportOperationsRefresh();
    notifyDriverLateCancel(previous, acao).catch((error) => console.error('late cancel driver push failed', ref.id, error));
    if (acao === 'trocar') {
      notifyDriversAboutRide(ref.id, updated).then((push) => saveRideDispatch(ref, push)).catch((error) => console.error('late cancel push failed', ref.id, error));
      notifyTelegramAboutRide(ref.id, updated).catch((error) => console.error('late cancel telegram failed', ref.id, error));
    }
    return res.json({ ok: true, status: updated.status });
  } catch (error) {
    return next(error);
  }
});

function rideArrivalMs(ride = {}) {
  return Number(ride.motoboyChegouEmMs || 0) || timestampMs(ride.motoboyChegouEm);
}

// Motoboy chegou, esperou 10 minutos e o cliente nao apareceu: cancela com motivo.
app.post('/api/rides/:rideId/wait-cancel', async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.body.driverCpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    await getDriverWithProof(driverCpf, req.body);
    const motivo = String(req.body.motivo || '');
    const detalhe = cleanText(req.body.detalhe, 300);
    const ref = db.collection('corridas').doc(String(req.params.rideId || ''));
    let ride = null;
    let esperouMin = 0;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const data = snap.data() || {};
      if (!snap.exists || onlyDigits(data.motoboyCpf) !== driverCpf) throw Object.assign(new Error('Esta corrida nao esta mais com voce.'), { status: 409, code: 'corrida_nao_e_sua' });
      const arrivedAt = rideArrivalMs(data);
      const blocker = waitCancelBlocker(data, arrivedAt, motivo, detalhe);
      if (blocker) throw blocker;
      esperouMin = Math.floor((Date.now() - arrivedAt) / 60000);
      ride = data;
      tx.update(ref, {
        status: 'cancelada',
        rastreamentoAtivo: false,
        motoboyLocalizacao: admin.firestore.FieldValue.delete(),
        localizacaoAtualizadaEm: admin.firestore.FieldValue.delete(),
        motivoCancelamento: `${motivo}${detalhe ? `: ${detalhe}` : ''} (motoboy esperou ${esperouMin} min no local)`,
        canceladoPor: data.motoboy || '',
        canceladoPorCpf: driverCpf,
        canceladoEm: admin.firestore.FieldValue.serverTimestamp(),
        cancelamentoEspera: { motivo, detalhe, esperouMin, chegouEmMs: arrivedAt, aceitaEmMs: timestampMs(data.aceitaEm), canceladoEmMs: Date.now(), chegadaPor: data.motoboyChegouPor || '' },
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      });
    });
    rideStatusCache.delete(ref.id);
    adminStateCache = null;
    driverAvailability.job('rides', ref.id, 'cancelada');
    driverAvailabilitySocket.publishAll();
    emitSupportOperationsRefresh();
    const number = clientWhatsappNumber(ride);
    if (number) sendEvolutionText(number, `Ola, ${ride.nome || 'cliente'}. O motoboy ${ride.motoboy || 'MotoJa'} chegou ao local de embarque, esperou ${esperouMin} minutos e cancelou a corrida.\n\nMotivo: ${motivo}${detalhe ? ` (${detalhe})` : ''}\n\nSe ainda precisar, peca uma nova corrida pelo app.`).catch((error) => console.error('wait cancel client whatsapp failed', ref.id, error));
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

// Cliente pagou em dinheiro (ou Pix direto ao motoboy): o motoboy avisa pelo app e a
// corrida fica no painel do dono, que confere e finaliza. Na entrega avulsa o codigo de
// quem recebeu precisa estar certo antes.
app.post('/api/rides/:rideId/cash-reported', async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.body.driverCpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    await getDriverWithProof(driverCpf, req.body);
    const ref = db.collection('corridas').doc(String(req.params.rideId || ''));
    let wrongCode = false;
    let attemptsUsed = 0;
    let appFeeDevida = 0;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const ride = snap.data() || {};
      const fail = (message, code, status = 409) => Object.assign(new Error(message), { code, status });
      if (!snap.exists || onlyDigits(ride.motoboyCpf) !== driverCpf) throw fail('Esta corrida nao esta mais com voce.', 'corrida_nao_e_sua');
      if (ride.status !== 'aceita') throw fail('Esta corrida nao esta mais em andamento.', 'corrida_nao_aceita');
      if (!ride.clienteAvisadoEm) throw fail('Avise o cliente antes de finalizar.', 'avise_o_cliente_antes_de_finalizar');
      if (ride.pagamento?.status === 'approved' && ride.pagamento?.valido !== false) throw fail('O pagamento ja foi aprovado pelo app. Toque em Finalizar.', 'pagamento_ja_aprovado');
      if (isStandaloneDelivery(ride)) {
        attemptsUsed = Number(ride.tentativasCodigoEntrega || 0);
        if (attemptsUsed >= STANDALONE_DELIVERY_CODE_MAX_ATTEMPTS) throw fail('Codigo de entrega bloqueado por tentativas erradas. Fale com o suporte MotoJa.', 'codigo_entrega_bloqueado', 423);
        if (!ride.codigoEntrega || onlyDigits(req.body.codigoEntrega) !== ride.codigoEntrega) { wrongCode = true; return; }
      }
      // Pago em dinheiro (ou Pix direto): finaliza na hora, sem esperar o dono. O motoboy ficou
      // com o valor todo, entao a taxa do app vira saldo devedor dele (descontado depois).
      const split = rideSplitAmounts(ride.pagamento?.total || ride.valor, ride.km, timestampMs(ride.criadaEm));
      appFeeDevida = split.appFee;
      const agora = Date.now();
      await recordDriverEarning(tx, driverCpf, driverEarningEvent('corrida', ref.id, { ...ride, pagoEmDinheiro: true, ganhoMotoboy: split.driverAmount }, agora));
      tx.set(ref, {
        status: 'finalizada',
        finalizadaEm: admin.firestore.FieldValue.serverTimestamp(),
        realizadaEm: admin.firestore.FieldValue.serverTimestamp(),
        pagoEmDinheiro: true,
        dinheiroInformado: { emMs: agora, motoboy: cleanText(ride.motoboy || '', 80), motoboyCpf: driverCpf, codigoConferido: isStandaloneDelivery(ride), finalizadaNaHora: true },
        rastreamentoAtivo: false,
        motoboyLocalizacao: admin.firestore.FieldValue.delete(),
        ganhoContabilizadoEm: admin.firestore.FieldValue.serverTimestamp(),
        ganhoMotoboy: split.driverAmount, ganhoApp: split.appFee,
        valorMotoboy: split.driverAmount, valorApp: split.appFee,
        percentualMotoboy: split.driverPercent, percentualApp: split.appPercent,
        dividaAppRegistrada: split.appFee,
        pagamento: { ...(ride.pagamento || {}), status: 'approved', metodo: 'dinheiro', forma: 'dinheiro', valido: true, total: split.total, appFee: split.appFee, driverAmount: split.driverAmount },
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      recordDriverDebt(tx, driverCpf, { centavos: Math.round(split.appFee * 100), tipo: 'dinheiro', refId: ref.id, descricao: `Taxa da corrida de ${ride.nome || 'cliente'} paga em dinheiro` });
      tx.set(db.collection('motoboys').doc(driverCpf), { corridaAtivaId: admin.firestore.FieldValue.delete(), atualizadoEm: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    });
    if (wrongCode) {
      await ref.set({ tentativasCodigoEntrega: admin.firestore.FieldValue.increment(1), atualizadaEm: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
      return res.status(409).json({ error: 'codigo_entrega_invalido', message: 'Codigo de entrega incorreto. Confira os 4 numeros com quem recebeu a encomenda.' });
    }
    rideStatusCache.delete(ref.id);
    adminStateCache = null;
    clearDriverProofCache(driverCpf);
    driverAvailability.job('rides', ref.id, 'finalizada');
    driverAvailabilitySocket.publishAll();
    emitSupportOperationsRefresh();
    const taxa = appFeeDevida.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
    return res.json({ ok: true, finalizada: true, taxaApp: appFeeDevida,
      message: `Corrida finalizada! A taxa do app (${taxa}) fica no seu saldo e é descontada da próxima corrida paga pelo app.` });
  } catch (error) {
    return next(error);
  }
});

// Avisa o motoboy que perdeu a corrida por atraso (push e Telegram particular).
async function notifyDriverLateCancel(ride = {}, acao = 'trocar') {
  const cpf = onlyDigits(ride.motoboyCpf);
  if (cpf.length !== 11) return;
  const driver = (await db.collection('motoboys').doc(cpf).get()).data() || {};
  const text = `O cliente ${acao === 'cancelar' ? 'cancelou a corrida' : 'chamou outro motoboy'}: você aceitou e não chegou em 15 minutos. Aceite só a corrida que você consegue buscar logo.`;
  const tokens = Object.entries(driver.fcmTokens || {}).filter(([, info]) => info?.ativo !== false).map(([token]) => token);
  if (tokens.length) {
    await admin.messaging().sendEachForMulticast({
      tokens,
      notification: { title: 'Corrida cancelada por atraso', body: text },
      apns: iosAlert('cancelada_atraso', { urgent: false, sound: 'default' }),
      webpush: { headers: { Urgency: 'high', TTL: '600' }, fcmOptions: { link: appUrl('/motoboy.html') } },
      data: { tipo: 'corrida_cancelada_atraso' }
    }).catch(() => null);
  }
  if (driver.telegramChatId) await driverTelegram.sendTo(driver.telegramChatId, `⏰ ${text}`);
}

app.get('/api/companies/daily-plan/status', assertCompany, async (req, res, next) => {
  try {
    const dia = todayKeySaoPaulo();
    const activation = dailyPlanActivation(req.company);
    res.json({
      ok: true,
      active: !!activation,
      expiraEmMs: activation?.until || 0,
      dia,
      tipoEntrega: DAILY_PLAN_TYPE,
      diaria: DAILY_PLAN_PRICE,
      taxaEntrega: DAILY_PLAN_DELIVERY_FEE,
      appFee: DAILY_PLAN_APP_FEE,
      taxaAvulsa: taxaAvulsaStatus(req.company),
      meioPeriodo: {
        active: !!halfPlanActiveUntil(req.company),
        expiraEmMs: halfPlanActiveUntil(req.company),
        tipoEntrega: HALF_PLAN_TYPE,
        valor: HALF_PLAN_PRICE,
        taxaEntrega: HALF_PLAN_DELIVERY_FEE
      }
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/companies/daily-plan/activate', assertCompany, assertCompanyApproved, createRideLimiter, async (req, res, next) => {
  try {
    const now = Date.now();
    const dia = todayKeySaoPaulo(new Date(now));
    const companyRef = req.companySnap.ref;
    const planRef = companyRef.collection('planosDiarios').doc(`${dia}-pro-${now}`);
    const expiraEmMs = dailyPlanEndMs(now);
    let balanceAfter = null;
    let alreadyActive = false;
    let activeUntil = expiraEmMs;

    await db.runTransaction(async (tx) => {
      const companySnap = await tx.get(companyRef);
      const current = dailyPlanActivation(companySnap.exists ? companySnap.data() || {} : {}, now);
      if (current) {
        alreadyActive = true;
        activeUntil = current.until;
        balanceAfter = companyBalance(companySnap.data() || {});
        return;
      }

      const balance = companyBalance(companySnap.exists ? companySnap.data() : {});
      if (balance.disponivel < DAILY_PLAN_PRICE) {
        const error = new Error('Saldo insuficiente para ativar o Plano Diario MotoJa Pro. Carregue saldo antes de aceitar.');
        error.status = 402;
        error.code = 'saldo_insuficiente';
        error.balance = balance;
        throw error;
      }
      const nextSaldo = money(balance.saldo - DAILY_PLAN_PRICE);
      tx.set(companyRef, {
        saldo: nextSaldo,
        reservado: balance.reservado,
        planoDiarioAtivoDia: dia,
        planoDiarioExpiraEmMs: expiraEmMs,
        planoDiarioAtivacaoId: planRef.id,
        planoDiarioTaxa: DAILY_PLAN_DELIVERY_FEE,
        ...taxaAvulsaResetFields(companySnap.exists ? companySnap.data() || {} : {}),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      tx.set(planRef, {
        status: 'ativo',
        dia,
        valor: DAILY_PLAN_PRICE,
        taxaEntrega: DAILY_PLAN_DELIVERY_FEE,
        appFee: DAILY_PLAN_APP_FEE,
        tipoEntrega: DAILY_PLAN_TYPE,
        ativadoEmMs: now,
        expiraEmMs,
        ativadoEm: admin.firestore.FieldValue.serverTimestamp()
      });
      mirrorPlanActivation(tx, req.companyId, companySnap.exists ? companySnap.data() || {} : {}, planRef.id,
        { tipo: 'diario', dia, valor: DAILY_PLAN_PRICE, tipoEntrega: DAILY_PLAN_TYPE, ativadoEmMs: now, expiraEmMs });
      tx.set(ledgerRef(req.companyId), {
        tipo: 'debito',
        origem: 'plano_diario_motoja_pro_ativado',
        valor: DAILY_PLAN_PRICE,
        saldoAntes: balance.saldo,
        saldoDepois: nextSaldo,
        reservadoAntes: balance.reservado,
        reservadoDepois: balance.reservado,
        criadoEm: admin.firestore.FieldValue.serverTimestamp()
      });
      balanceAfter = companyBalance({ saldo: nextSaldo, reservado: balance.reservado });
    });

    res.json({ ok: true, active: true, alreadyActive, dia, expiraEmMs: activeUntil, balance: balanceAfter, tipoEntrega: DAILY_PLAN_TYPE, diaria: DAILY_PLAN_PRICE, taxaEntrega: DAILY_PLAN_DELIVERY_FEE });
  } catch (error) {
    if (error.code === 'saldo_insuficiente') {
      return res.status(error.status || 402).json({ error: 'saldo_insuficiente', message: error.message, balance: error.balance || null });
    }
    next(error);
  }
});

// Finalizar expediente: fecha o Plano Diario agora. Entregas ja chamadas continuam normais;
// novas chamadas com R$ 4,00 so depois de abrir outro expediente.
app.post('/api/companies/daily-plan/finish', assertCompany, async (req, res, next) => {
  try {
    const now = Date.now();
    const companyRef = req.companySnap.ref;
    let closed = false;
    await db.runTransaction(async (tx) => {
      const companySnap = await tx.get(companyRef);
      const company = companySnap.exists ? companySnap.data() || {} : {};
      const current = dailyPlanActivation(company, now);
      if (!current) return;
      closed = true;
      tx.set(companyRef, { planoDiarioExpiraEmMs: now, planoDiarioEncerradoEmMs: now, atualizadaEm: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
      if (current.planDocId) {
        tx.set(companyRef.collection('planosDiarios').doc(current.planDocId), { status: 'encerrado', expiraEmMs: now, encerradoEmMs: now }, { merge: true });
        tx.set(planActivationRef(planActivationKey(req.companyId, current.planDocId)), { expiraEmMs: now, encerradoEmMs: now }, { merge: true });
        driverPlansCache.clear();
      }
    });
    res.json({ ok: true, active: false, closed, encerradoEmMs: now });
  } catch (error) {
    next(error);
  }
});

app.post('/api/companies/half-plan/activate', assertCompany, assertCompanyApproved, createRideLimiter, async (req, res, next) => {
  try {
    const companyRef = req.companySnap.ref;
    const now = Date.now();
    const dia = todayKeySaoPaulo(new Date(now));
    const planRef = companyRef.collection('planosDiarios').doc(`${dia}-meio-${now}`);
    let balanceAfter = null;
    let alreadyActive = false;
    let expiraEmMs = 0;

    await db.runTransaction(async (tx) => {
      const companySnap = await tx.get(companyRef);
      const company = companySnap.exists ? companySnap.data() || {} : {};
      const balance = companyBalance(company);
      const activeUntil = halfPlanActiveUntil(company, now);
      if (activeUntil) {
        alreadyActive = true;
        expiraEmMs = activeUntil;
        balanceAfter = balance;
        return;
      }
      if (balance.disponivel < HALF_PLAN_PRICE) {
        const error = new Error('Saldo insuficiente para ativar o Plano Meio Periodo MotoJa. Carregue saldo antes de aceitar.');
        error.status = 402;
        error.code = 'saldo_insuficiente';
        error.balance = balance;
        throw error;
      }
      const nextSaldo = money(balance.saldo - HALF_PLAN_PRICE);
      expiraEmMs = now + HALF_PLAN_DURATION_MS;
      tx.set(companyRef, {
        saldo: nextSaldo,
        reservado: balance.reservado,
        meioPeriodoExpiraEmMs: expiraEmMs,
        meioPeriodoAtivacaoId: planRef.id,
        ...taxaAvulsaResetFields(company),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      tx.set(planRef, {
        status: 'ativo',
        tipo: 'meio_periodo',
        dia,
        valor: HALF_PLAN_PRICE,
        taxaEntrega: HALF_PLAN_DELIVERY_FEE,
        appFee: HALF_PLAN_APP_FEE,
        tipoEntrega: HALF_PLAN_TYPE,
        ativadoEmMs: now,
        expiraEmMs,
        ativadoEm: admin.firestore.FieldValue.serverTimestamp()
      });
      mirrorPlanActivation(tx, req.companyId, company, planRef.id,
        { tipo: 'meio_periodo', dia, valor: HALF_PLAN_PRICE, tipoEntrega: HALF_PLAN_TYPE, ativadoEmMs: now, expiraEmMs });
      tx.set(ledgerRef(req.companyId), {
        tipo: 'debito',
        origem: 'meio_periodo_motoja_ativado',
        valor: HALF_PLAN_PRICE,
        saldoAntes: balance.saldo,
        saldoDepois: nextSaldo,
        reservadoAntes: balance.reservado,
        reservadoDepois: balance.reservado,
        criadoEm: admin.firestore.FieldValue.serverTimestamp()
      });
      balanceAfter = companyBalance({ saldo: nextSaldo, reservado: balance.reservado });
    });

    res.json({ ok: true, active: true, alreadyActive, expiraEmMs, balance: balanceAfter, tipoEntrega: HALF_PLAN_TYPE, valor: HALF_PLAN_PRICE, taxaEntrega: HALF_PLAN_DELIVERY_FEE });
  } catch (error) {
    if (error.code === 'saldo_insuficiente') {
      return res.status(error.status || 402).json({ error: 'saldo_insuficiente', message: error.message, balance: error.balance || null });
    }
    next(error);
  }
});

app.post('/api/deliveries', assertCompany, assertCompanyApproved, createRideLimiter, async (req, res, next) => {
  try {
    const delivery = deliveryPublicData(req.body);
    delivery.confirmacaoEmpresaVersao = (req.company.pagamentoModo === 'mercadopago') ? 1 : 0;
    delivery.telefoneEmpresa = req.companyId;
    delivery.telefoneContato = onlyDigits(req.company.telefoneContato || req.companyId);
    delivery.empresa = cleanText(req.company.empresa || delivery.empresa, 120);
    delivery.responsavel = cleanText(req.company.responsavel || delivery.responsavel, 120);
    if (delivery.entregaNaNota) {
      prepareQuickDelivery(delivery, req.body.paradas, req.company, isFixedFoodDelivery(delivery.tipoEntrega));
    }
    if (!delivery.empresa || !delivery.responsavel || !delivery.retirada || !delivery.entrega || delivery.telefoneEmpresa.length < 10 || delivery.telefoneEmpresa.length > 11) {
      return res.status(400).json({ error: 'preencha_empresa_responsavel_telefone_retirada_entrega' });
    }
    if (delivery.telefoneRecebedor && (delivery.telefoneRecebedor.length < 10 || delivery.telefoneRecebedor.length > 11)) {
      return res.status(400).json({ error: 'telefone_recebedor_invalido', message: 'Confira o WhatsApp opcional de quem recebe ou deixe o campo vazio.' });
    }
    if (!isPricedDeliveryType(delivery.tipoEntrega)) {
      return res.status(400).json({ error: 'tipo_entrega_sem_preco', message: 'Selecione um tipo de entrega com preco definido.' });
    }
    if (delivery.entregaNaNota) {
      const pickup = await geocodeCapturedAddress(delivery.retirada);
      delivery.retiradaLat = pickup.lat;
      delivery.retiradaLon = pickup.lon;
      delivery.retiradaEncontrada = pickup.text;
      delivery.retiradaMapa = `https://www.google.com/maps?q=${pickup.lat},${pickup.lon}`;
    } else {
      if (delivery.paradas > 1 && !delivery.enderecosExtras) {
        return res.status(400).json({ error: 'enderecos_extras_obrigatorios', message: 'Informe os enderecos dos pontos extras.' });
      }
      const pontosExtras = Array.isArray(delivery.pontosExtras) ? delivery.pontosExtras : [];
      if (delivery.paradas > 1 && pontosExtras.length !== delivery.paradas - 1) {
        return res.status(400).json({ error: 'pontos_extras_invalidos', message: `Informe exatamente ${delivery.paradas - 1} ponto(s) extra(s).` });
      }
      if (pontosExtras.some((p) => {
        const telefone = onlyDigits(p.telefoneRecebedor);
        return !String(p.digitado || '').trim() || (telefone && (telefone.length < 10 || telefone.length > 11)) || !validCoordinate(p);
      })) {
        return res.status(400).json({ error: 'pontos_extras_invalidos', message: 'Confira o endereco de cada ponto extra e qualquer WhatsApp opcional preenchido.' });
      }
      ensureResolvedPlaceMatches(delivery.retirada, delivery.retiradaEncontrada || delivery.retirada, 'Endereco de retirada');
      ensureResolvedAddressIsSpecific(delivery.retirada, delivery.retiradaEncontrada || delivery.retirada, 'Endereco de retirada');
      ensureResolvedPlaceMatches(delivery.entrega, delivery.entregaEncontrada || delivery.entrega, 'Endereco de entrega');
      ensureResolvedAddressIsSpecific(delivery.entrega, delivery.entregaEncontrada || delivery.entrega, 'Endereco de entrega');
      pontosExtras.forEach((point) => {
        ensureResolvedPlaceMatches(point.digitado, point.encontrado || point.digitado, `Ponto ${point.ordem || ''}`.trim());
        ensureResolvedAddressIsSpecific(point.digitado, point.encontrado || point.digitado, `Ponto ${point.ordem || ''}`.trim());
      });
      const addressesToVerify = [
        { label: 'retirada', text: delivery.retirada, point: { lat: delivery.retiradaLat, lon: delivery.retiradaLon } },
        { label: 'entrega', text: delivery.entrega, point: { lat: delivery.entregaLat, lon: delivery.entregaLon } },
        ...pontosExtras.map((point, index) => ({
          label: `ponto ${index + 2}`,
          text: point.digitado,
          point: { lat: point.lat, lon: point.lon }
        }))
      ];
      const verifiedAddresses = await Promise.all(addressesToVerify.map(async (item) => {
        const verified = await geocodeCapturedAddress(item.text, item.point);
        const differenceKm = coordinateDistanceKm(item.point, verified);
        if (!Number.isFinite(differenceKm) || differenceKm > 2.5) {
          const error = new Error(`As coordenadas do endereco de ${item.label} nao conferem com o endereco digitado. Calcule novamente.`);
          error.status = 400;
          error.code = 'coordenadas_endereco_divergentes';
          throw error;
        }
        return verified;
      }));
      delivery.retiradaLat = verifiedAddresses[0].lat;
      delivery.retiradaLon = verifiedAddresses[0].lon;
      delivery.retiradaEncontrada = verifiedAddresses[0].text;
      delivery.entregaLat = verifiedAddresses[1].lat;
      delivery.entregaLon = verifiedAddresses[1].lon;
      delivery.entregaEncontrada = verifiedAddresses[1].text;
      pontosExtras.forEach((point, index) => {
        const verified = verifiedAddresses[index + 2];
        point.lat = verified.lat;
        point.lon = verified.lon;
        point.encontrado = verified.text;
        point.mapa = `https://www.google.com/maps?q=${verified.lat},${verified.lon}`;
      });
      if (!isFixedFoodDelivery(delivery.tipoEntrega)) {
        const serverKm = await calculateRouteDistanceKm([
          { lat: delivery.retiradaLat, lon: delivery.retiradaLon },
          { lat: delivery.entregaLat, lon: delivery.entregaLon },
          ...pontosExtras.map((point) => ({ lat: point.lat, lon: point.lon }))
        ]);
        delivery.km = serverKm;
      }
      ensureDistantRouteIsPlausible(
        delivery.km,
        { origem: `${delivery.retirada || ''} ${delivery.retiradaEncontrada || ''} ${String(delivery.cidadeOperacao || '').replace(/_/g, ' ')}` },
        delivery.entrega,
        delivery.entregaEncontrada,
        ...pontosExtras.flatMap((point) => [point.digitado, point.encontrado])
      );
      if (!delivery.valor || delivery.valor <= 0) {
        return res.status(400).json({ error: 'valor_invalido' });
      }
      if (money(delivery.valor) !== expectedDeliveryFare(delivery.km, delivery.paradas, delivery.tipoEntrega, delivery)) {
        return res.status(400).json({ error: 'valor_nao_confere_com_tabela_entrega' });
      }

    }
    const duplicateDeliveryId = await findRecentDuplicateDelivery(delivery);
    if (duplicateDeliveryId) {
      return res.status(200).json({
        deliveryId: duplicateDeliveryId,
        duplicated: true,
        message: 'Entrega igual ja foi enviada agora. Aguarde a resposta dos motoboys.',
        telegram: { sent: false, skipped: true }
      });
    }

    const ref = delivery.clientRequestId
      ? db.collection('entregas').doc(delivery.clientRequestId)
      : db.collection('entregas').doc();
    let created = false;

    await db.runTransaction(async (tx) => {
      const existing = await tx.get(ref);
      if (existing.exists) {
        const previous = existing.data() || {};
        if (onlyDigits(previous.telefoneEmpresa || previous.empresaId) !== delivery.telefoneEmpresa
          || (previous.entregaNaNota === true) !== delivery.entregaNaNota
          || (delivery.entregaNaNota && (previous.regiaoEntrega !== delivery.regiaoEntrega || previous.paradas !== delivery.paradas || previous.tipoEntrega !== delivery.tipoEntrega))) {
          const error = new Error('Codigo de chamada ja utilizado por outro pedido. Atualize a tela e tente novamente.');
          error.status = 409;
          error.code = 'codigo_chamada_divergente';
          throw error;
        }
        return;
      }

      const companyRef = req.companySnap.ref;
      const companySnap = await tx.get(companyRef);
      const balance = companyBalance(companySnap.exists ? companySnap.data() : {});
      const integrationDocId = delivery.integracaoOrigem && delivery.integracaoPedidoId
        ? externalOrderDocId(delivery.integracaoOrigem, delivery.integracaoPedidoId)
        : '';
      const integrationRef = integrationDocId ? companyRef.collection('integracaoPedidos').doc(integrationDocId) : null;
      const pendingIntegrationRef = integrationDocId ? integrationPendingRef(req.companyId, delivery.integracaoOrigem, delivery.integracaoPedidoId) : null;
      if (integrationRef) {
        const integrationSnap = await tx.get(integrationRef);
        const legacyImport = integrationSnap.exists && isUnsentLegacyImport(integrationSnap.data());
        if (integrationSnap.exists && !legacyImport) {
          const error = new Error('Esse pedido da API ja foi enviado para os motoboys.');
          error.status = 409;
          error.code = 'pedido_integracao_ja_processado';
          throw error;
        }
        const pendingSnap = await tx.get(pendingIntegrationRef);
        const legacy = legacyImport ? integrationSnap.data() : null;
        const legacyMs = Number(legacy?.recebidoEmMs || 0);
        const pending = pendingSnap.exists ? pendingSnap.data() || {} : legacyMs ? {
          ...legacy,
          recebidoDia: dateKeySaoPaulo(new Date(legacyMs)),
          validUntilMs: legacyMs + 24 * 60 * 60 * 1000
        } : null;
        if (!pending || pending.recebidoDia !== todayKeySaoPaulo() || Number(pending.validUntilMs || 0) < Date.now()) {
          const error = new Error('Pedido da API nao esta mais liberado. Teste a integracao novamente para carregar somente pedidos de hoje.');
          error.status = 409;
          error.code = 'pedido_integracao_nao_liberado';
          throw error;
        }
        if (normalizeText(pending.enderecoEntrega) !== normalizeText(delivery.entrega)) {
          const error = new Error('Endereco do pedido da API foi alterado. Para evitar fraude ou erro de saldo, teste a integracao novamente.');
          error.status = 409;
          error.code = 'pedido_integracao_endereco_alterado';
          throw error;
        }
      }
      const dailyPlan = isDailyPlanDelivery(delivery.tipoEntrega);
      if (dailyPlan) {
        await attachDailyPlan(tx, delivery, req.companyId, companyRef, companySnap.exists ? companySnap.data() || {} : {},
          'Plano Diario MotoJa Pro nao esta ativo agora. Ative e desconte R$ 70,00 antes de usar a taxa fixa de R$ 4,00.');
        delivery.taxaFixaEntrega = DAILY_PLAN_DELIVERY_FEE;
        delivery.empresaFicaPorTaxa = DAILY_PLAN_APP_FEE;
        delivery.planoAppFee = planDeliveryAmounts(delivery).appFee;
        if (!delivery.entregaNaNota) delivery.precoLabel = 'Plano Diario MotoJa Pro ativo: R$ 4,00 em Conchal e R$ 10,00 nos distritos por entrega/ponto';
      }
      if (isHalfPlanDelivery(delivery.tipoEntrega)) {
        const company = companySnap.exists ? companySnap.data() || {} : {};
        const until = halfPlanActiveUntil(company);
        if (!until) throw halfPlanInactiveError();
        delivery.meioPeriodo = true;
        delivery.meioPeriodoAtivacaoId = company.meioPeriodoAtivacaoId || '';
        delivery.meioPeriodoExpiraEmMs = until;
        if (delivery.meioPeriodoAtivacaoId) {
          const halfSnap = await tx.get(companyRef.collection('planosDiarios').doc(delivery.meioPeriodoAtivacaoId));
          applyPlanDriver(delivery, req.companyId, delivery.meioPeriodoAtivacaoId, halfSnap.exists ? halfSnap.data() : {});
        }
        delivery.taxaFixaEntrega = HALF_PLAN_DELIVERY_FEE;
        delivery.empresaFicaPorTaxa = HALF_PLAN_APP_FEE;
        delivery.planoAppFee = planDeliveryAmounts(delivery).appFee;
        if (!delivery.entregaNaNota) delivery.precoLabel = 'Plano Meio Periodo MotoJa ativo: R$ 5,50 em Conchal e R$ 12,00 nos distritos por entrega/ponto';
      }
      const taxaAvulsa = consumeTaxaAvulsa(companySnap.exists ? companySnap.data() || {} : {}, delivery);
      if (taxaAvulsa) {
        delivery.taxaAvulsaContada = taxaAvulsa.contadas;
        delivery.taxaAvulsaCiclo = taxaAvulsa.ciclo;
      }
      if (balance.disponivel < delivery.valor) {
        const error = new Error('Saldo insuficiente. Faca um deposito e aguarde aprovacao do dono antes de chamar motoboy.');
        error.status = 402;
        error.code = 'saldo_insuficiente';
        error.balance = balance;
        throw error;
      }
      const nextReserved = money(balance.reservado + delivery.valor);

      tx.set(companyRef, {
        telefoneEmpresa: req.companyId,
        saldo: balance.saldo,
        reservado: nextReserved,
        ...(taxaAvulsa ? { taxaAvulsaUsadas: taxaAvulsa.usadas } : {}),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });

      tx.set(ledgerRef(delivery.telefoneEmpresa), {
        tipo: 'reserva',
        origem: 'entrega_criada',
        entregaId: ref.id,
        valor: delivery.valor,
        saldoAntes: balance.saldo,
        saldoDepois: balance.saldo,
        reservadoAntes: balance.reservado,
        reservadoDepois: nextReserved,
        criadoEm: admin.firestore.FieldValue.serverTimestamp()
      });

      if (integrationRef) {
        tx.set(integrationRef, {
          origem: delivery.integracaoOrigem,
          pedidoId: delivery.integracaoPedidoId,
          recebidoEm: delivery.integracaoPedidoRecebidoEm || '',
          entregaId: ref.id,
          status: 'enviado_motoboy',
          criadoEm: admin.firestore.FieldValue.serverTimestamp()
        });
        tx.delete(pendingIntegrationRef);
      }

      tx.set(ref, {
        ...delivery,
        empresaId: delivery.telefoneEmpresa,
        bairroEntrega: bairroFromAddress(delivery.entregaEncontrada || delivery.entrega),
        tipo: 'entrega_empresarial',
        status: 'pendente',
        pagamento: 'saldo_pre_pago_empresa',
        saldoReservado: delivery.valor,
        criadaEm: admin.firestore.FieldValue.serverTimestamp(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      });
      created = true;
    });

    if (!created) {
      return res.status(200).json({ deliveryId: ref.id, duplicated: true });
    }

    const telegram = await notifyTelegramAboutDelivery(ref.id, delivery).catch((error) => {
      console.error('telegram delivery notify failed', error);
      return { sent: false, failed: true };
    });
    const push = await notifyDriversAboutDelivery(ref.id, delivery).catch((error) => {
      console.error('push delivery notify failed', error);
      return { sent: 0, failed: 1 };
    });

    emitDeliveryTracking(delivery.empresaId || delivery.telefoneEmpresa, {
      deliveryId: ref.id,
      status: 'pendente',
      rastreamentoAtivo: false
    });

    res.status(201).json({ deliveryId: ref.id, telegram, push });
  } catch (error) {
    if (error.code === 'saldo_insuficiente') {
      return res.status(error.status || 402).json({
        error: 'saldo_insuficiente',
        message: error.message,
        balance: error.balance || null
      });
    }
    if (error.code === 'plano_diario_inativo' || error.code === 'taxa_avulsa_bloqueada') {
      return res.status(error.status || 403).json({ error: error.code, message: error.message });
    }
    next(error);
  }
});

app.post('/api/companies/exclusive-service', assertCompany, assertCompanyApproved, createRideLimiter, async (req, res, next) => {
  try {
    const empresa = cleanText(req.body.empresa || req.company.empresa || '', 120);
    const responsavel = cleanText(req.body.responsavel || req.company.responsavel || '', 120);
    const retirada = cleanText(req.body.retirada || req.company.retirada || '', 300);
    const horario = cleanText(req.body.horario || 'Horario a combinar com suporte MotoJa', 120);
    if (!empresa || !responsavel) {
      return res.status(400).json({ error: 'dados_empresa_invalidos', message: 'Entre na conta da empresa e confira empresa/responsavel.' });
    }

    const valor = 70;
    const driverAmount = 50;
    const appFee = 20;
    const taxaFixaEntrega = 4;
    const empresaFicaPorTaxa = 1;
    const ref = db.collection('entregas').doc();
    const companyRef = req.companySnap.ref;

    await db.runTransaction(async (tx) => {
      const companySnap = await tx.get(companyRef);
      const balance = companyBalance(companySnap.exists ? companySnap.data() : {});
      if (balance.disponivel < valor) {
        const error = new Error('Saldo insuficiente para contratar o MotoJa Exclusivo. Carregue saldo antes de aceitar a diaria.');
        error.status = 402;
        error.code = 'saldo_insuficiente';
        error.balance = balance;
        throw error;
      }
      const nextReserved = money(balance.reservado + valor);

      tx.set(companyRef, {
        saldo: balance.saldo,
        reservado: nextReserved,
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });

      tx.set(ledgerRef(req.companyId), {
        tipo: 'reserva',
        origem: 'motoja_exclusivo_contratado',
        entregaId: ref.id,
        valor,
        saldoAntes: balance.saldo,
        saldoDepois: balance.saldo,
        reservadoAntes: balance.reservado,
        reservadoDepois: nextReserved,
        criadoEm: admin.firestore.FieldValue.serverTimestamp()
      });

      tx.set(ref, {
        empresa,
        responsavel,
        telefoneEmpresa: req.companyId,
        empresaId: req.companyId,
        telefoneContato: onlyDigits(req.company.telefoneContato || req.companyId),
        tipo: 'servico_exclusivo',
        tipoEntrega: 'MotoJa Exclusivo',
        retirada: retirada || 'Loja da empresa',
        entrega: 'Motoboy dedicado para a loja',
        entregaEncontrada: 'Servico exclusivo sem rota fixa',
        recebedor: responsavel,
        telefoneRecebedor: req.companyId,
        km: 0,
        valor,
        precoLabel: 'Diaria MotoJa Exclusivo: R$ 70,00',
        horario,
        periodo: horario,
        taxaFixaEntrega,
        empresaFicaPorTaxa,
        ganhoMotoboyPrevisto: driverAmount,
        ganhoAppPrevisto: appFee,
        saldoReservado: valor,
        status: 'pendente',
        pagamento: 'saldo_pre_pago_empresa',
        observacao: 'Motoboy dedicado para empresa no horario combinado. Plano sujeito a disponibilidade e confirmacao do suporte MotoJa.',
        criadaEm: admin.firestore.FieldValue.serverTimestamp(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      });
    });

    const job = {
      empresa,
      responsavel,
      telefoneEmpresa: req.companyId,
      tipo: 'servico_exclusivo',
      tipoEntrega: 'MotoJa Exclusivo',
      valor,
      horario,
      observacao: 'Motoboy dedicado para empresa no horario combinado.'
    };
    const telegram = await notifyTelegramAboutDelivery(ref.id, job).catch((error) => {
      console.error('telegram exclusive notify failed', error);
      return { sent: false, failed: true };
    });
    const push = await notifyDriversAboutDelivery(ref.id, job).catch((error) => {
      console.error('push exclusive notify failed', error);
      return { sent: 0, failed: 1 };
    });

    return res.status(201).json({
      ok: true,
      deliveryId: ref.id,
      valor,
      motoboy: driverAmount,
      app: appFee,
      taxaFixaEntrega,
      empresaFicaPorTaxa,
      telegram,
      push
    });
  } catch (error) {
    if (error.code === 'saldo_insuficiente') {
      return res.status(error.status || 402).json({
        error: 'saldo_insuficiente',
        message: error.message,
        balance: error.balance || null
      });
    }
    return next(error);
  }
});

app.post('/api/deliveries/:deliveryId/renew', assertCompany, assertCompanyApproved, createRideLimiter, async (req, res, next) => {
  try {
    const ref = db.collection('entregas').doc(String(req.params.deliveryId || ''));
    let renewedDelivery = null;

    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        const error = new Error('Entrega nao encontrada.');
        error.status = 404;
        error.code = 'entrega_nao_encontrada';
        throw error;
      }

      const delivery = snap.data() || {};
      if (onlyDigits(delivery.empresaId || delivery.telefoneEmpresa) !== req.companyId) {
        const error = new Error('Entrega nao pertence a esta empresa.');
        error.status = 403;
        error.code = 'empresa_nao_confere';
        throw error;
      }
      if (!['pendente', 'expirada'].includes(delivery.status)) {
        const error = new Error('Essa entrega nao pode ser chamada novamente agora.');
        error.status = 409;
        error.code = 'entrega_nao_renovavel';
        throw error;
      }

      await assertQuickDailyPlanRenewable(tx, delivery, req.companyId);
      const valor = money(delivery.saldoReservado || delivery.valor || 0);
      const companyRef = req.companySnap.ref;
      const companySnap = await tx.get(companyRef);
      const balance = companyBalance(companySnap.exists ? companySnap.data() : {});
      const precisaReservar = delivery.status === 'expirada' || !!delivery.saldoLiberadoEm;
      if (precisaReservar && balance.disponivel < valor) {
        const error = new Error('Saldo insuficiente para chamar esta entrega novamente.');
        error.status = 402;
        error.code = 'saldo_insuficiente';
        error.balance = balance;
        throw error;
      }

      const nextReserved = precisaReservar ? money(balance.reservado + valor) : balance.reservado;
      if (precisaReservar) {
        tx.set(companyRef, {
          reservado: nextReserved,
          atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
        tx.set(ledgerRef(companyRef.id), {
          tipo: 'reserva',
          origem: 'entrega_renovada',
          entregaId: ref.id,
          valor,
          saldoAntes: balance.saldo,
          saldoDepois: balance.saldo,
          reservadoAntes: balance.reservado,
          reservadoDepois: nextReserved,
          criadoEm: admin.firestore.FieldValue.serverTimestamp()
        });
      }

      renewedDelivery = { ...delivery, status: 'pendente' };
      tx.update(ref, {
        status: 'pendente',
        motoboy: '',
        motoboyCpf: '',
        motoboyCnh: '',
        motoboyTelefone: '',
        aceitaEm: null,
        expiradaEm: null,
        saldoLiberadoEm: admin.firestore.FieldValue.delete(),
        renovacoes: Number(delivery.renovacoes || 0) + 1,
        renovadaEm: admin.firestore.FieldValue.serverTimestamp(),
        criadaEm: admin.firestore.FieldValue.serverTimestamp(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      });
    });

    const telegram = await notifyTelegramAboutDelivery(ref.id, renewedDelivery).catch((error) => {
      console.error('telegram delivery renew notify failed', error);
      return { sent: false, failed: true };
    });
    const push = await notifyDriversAboutDelivery(ref.id, renewedDelivery).catch((error) => {
      console.error('push delivery renew notify failed', error);
      return { sent: 0, failed: 1 };
    });
    res.json({ ok: true, deliveryId: ref.id, telegram, push });
  } catch (error) {
    if (error.code === 'saldo_insuficiente') {
      return res.status(error.status || 402).json({
        error: 'saldo_insuficiente',
        message: error.message,
        balance: error.balance || null
      });
    }
    next(error);
  }
});

app.post('/api/admin/deliveries/:deliveryId/renew', assertOwner, async (req, res, next) => {
  try {
    const ref = db.collection('entregas').doc(String(req.params.deliveryId || ''));
    let renewedDelivery = null;

    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        const error = new Error('Entrega nao encontrada.');
        error.status = 404;
        throw error;
      }

      const delivery = snap.data() || {};
      if (!['pendente', 'expirada'].includes(delivery.status)) {
        const error = new Error('Essa entrega nao pode ser chamada novamente agora.');
        error.status = 409;
        throw error;
      }

      const valor = money(delivery.saldoReservado || delivery.valor || 0);
      const companyRef = companyRefFromPhone(delivery.empresaId || delivery.telefoneEmpresa);
      if (!companyRef || valor <= 0) {
        const error = new Error('Dados da empresa invalidos para renovar a entrega.');
        error.status = 409;
        throw error;
      }

      await assertQuickDailyPlanRenewable(tx, delivery, companyRef.id);
      const companySnap = await tx.get(companyRef);
      const balance = companyBalance(companySnap.exists ? companySnap.data() : {});
      const precisaReservar = delivery.status === 'expirada' || !!delivery.saldoLiberadoEm;
      if (precisaReservar && balance.disponivel < valor) {
        const error = new Error('Saldo insuficiente para chamar esta entrega novamente.');
        error.status = 402;
        throw error;
      }

      const nextReserved = precisaReservar ? money(balance.reservado + valor) : balance.reservado;
      if (precisaReservar) {
        tx.set(companyRef, {
          reservado: nextReserved,
          atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
        tx.set(ledgerRef(companyRef.id), {
          tipo: 'reserva',
          origem: 'entrega_renovada_pelo_dono',
          entregaId: ref.id,
          valor,
          saldoAntes: balance.saldo,
          saldoDepois: balance.saldo,
          reservadoAntes: balance.reservado,
          reservadoDepois: nextReserved,
          criadoEm: admin.firestore.FieldValue.serverTimestamp()
        });
      }

      renewedDelivery = { ...delivery, status: 'pendente' };
      tx.update(ref, {
        status: 'pendente',
        motoboy: '',
        motoboyCpf: '',
        motoboyCnh: '',
        motoboyTelefone: '',
        aceitaEm: null,
        expiradaEm: null,
        saldoLiberadoEm: admin.firestore.FieldValue.delete(),
        renovacoes: Number(delivery.renovacoes || 0) + 1,
        renovadaPeloDonoEm: admin.firestore.FieldValue.serverTimestamp(),
        criadaEm: admin.firestore.FieldValue.serverTimestamp(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      });
    });

    const telegram = await notifyTelegramAboutDelivery(ref.id, renewedDelivery).catch((error) => {
      console.error('telegram admin delivery renew notify failed', error);
      return { sent: false, failed: true };
    });
    const push = await notifyDriversAboutDelivery(ref.id, renewedDelivery).catch((error) => {
      console.error('push admin delivery renew notify failed', error);
      return { sent: 0, failed: 1 };
    });
    res.json({ ok: true, deliveryId: ref.id, telegram, push });
  } catch (error) {
    next(error);
  }
});

// Dono chama de novo uma corrida que expirou sem motoboy (como o "Chamar novamente" das entregas).
app.post('/api/admin/rides/:rideId/renew', assertOwner, async (req, res, next) => {
  try {
    const ref = db.collection('corridas').doc(String(req.params.rideId || ''));
    let renewedRide = null;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        const error = new Error('Corrida nao encontrada.');
        error.status = 404;
        error.code = 'corrida_nao_encontrada';
        throw error;
      }
      const ride = snap.data() || {};
      if (!['pendente', 'expirada'].includes(ride.status)) {
        const error = new Error('Essa corrida nao pode ser chamada novamente agora.');
        error.status = 409;
        error.code = 'corrida_nao_renovavel';
        throw error;
      }
      // Prazo novo a partir de agora (o alerta do app conta os 10 min por criadaEm).
      renewedRide = { ...ride, status: 'pendente', criadaEm: { seconds: Math.floor(Date.now() / 1000) } };
      tx.update(ref, {
        status: 'pendente',
        renovacoes: Number(ride.renovacoes || 0) + 1,
        expiradaEm: null,
        renovadaPeloDonoEm: admin.firestore.FieldValue.serverTimestamp(),
        criadaEm: admin.firestore.FieldValue.serverTimestamp(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      });
    });
    rideStatusCache.delete(ref.id);
    const push = await notifyDriversAboutRide(ref.id, renewedRide).catch((error) => {
      console.error('push admin ride renew notify failed', error);
      return { sent: 0, failed: 1 };
    });
    const telegram = await notifyTelegramAboutRide(ref.id, renewedRide).catch((error) => {
      console.error('telegram admin ride renew notify failed', error);
      return { sent: false, failed: true };
    });
    res.json({ ok: true, rideId: ref.id, push, telegram });
  } catch (error) {
    next(error);
  }
});

app.post('/api/rides/:rideId/accept', async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.body.driverCpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });

    const driver = await getDriverWithProof(driverCpf, req.body);
    if (driverTermsMissing(driver)) throw driverTermsError();
    let acceptedRide = null;
    let alreadyAccepted = false;
    const rideRef = db.collection('corridas').doc(req.params.rideId);

    await db.runTransaction(async (tx) => {
      const rideSnap = await tx.get(rideRef);
      if (!rideSnap.exists) {
        const error = new Error('Corrida nao encontrada.');
        error.status = 404;
        throw error;
      }

      const ride = rideSnap.data();
      if (ride.status === 'aceita' && onlyDigits(ride.motoboyCpf) === driverCpf) {
        acceptedRide = ride;
        alreadyAccepted = true;
        return;
      }
      if (ride.status !== 'pendente') {
        const error = new Error(`Corrida ja foi aceita por ${ride.motoboy || 'outro motoboy'}.`);
        error.status = 409;
        throw error;
      }

      const city = rideOperatingCity(ride);
      if (!driverRideCities(driver)[city]) {
        const error = new Error(`Esta corrida e de ${rideCityLabel(city)}. Voce recebe servicos da cidade onde o seu GPS esta.`);
        error.status = 403;
        error.code = 'cidade_desativada';
        throw error;
      }
      if (!driverServices(driver)[rideServiceKind(ride)]) {
        const error = new Error(rideServiceKind(ride) === 'entrega'
          ? 'Ligue "Entregas" no início do app para aceitar entregas.'
          : 'Ligue "Moto táxi" no início do app para aceitar corridas.');
        error.status = 403;
        error.code = 'servico_desativado';
        throw error;
      }

      acceptedRide = ride;
      tx.update(rideRef, {
        status: 'aceita',
        motoboy: driver.nome || req.body.driverName || '',
        motoboyCpf: driverCpf,
        motoboyCnh: driver.cnh || '',
        motoboyTelefone: driver.telefone || '',
        motoboyFoto: driver.fotoMotoboy || '',
        aceitaEm: admin.firestore.FieldValue.serverTimestamp(),
        // Aceitar ja inicia o trajeto: GPS ligado e cliente avisado pelo app/WhatsApp da MotoJa.
        clienteAvisadoEm: admin.firestore.FieldValue.serverTimestamp(),
        clienteAvisadoPor: driver.nome || req.body.driverName || '',
        rastreamentoAtivo: true,
        // So o cliente ve: o motoboy pede no destino quando o GPS nao confirma a chegada.
        ...(!isStandaloneDelivery(ride) && !ride.codigoChegada ? { codigoChegada: codigoChegada() } : {}),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      });
    });

    if (alreadyAccepted) {
      return res.json({
        ok: true,
        alreadyAccepted: true,
        payment: acceptedRide?.pagamento || null,
        job: privateDriverJob(serializeFirestore({ id: rideRef.id, ...acceptedRide }))
      });
    }

    driverAvailability.job('rides', req.params.rideId, 'aceita', driverCpf);
    driverAvailabilitySocket.publish(driverCpf);
    let payment = null;
    try {
      payment = await createPaymentPreference(req.params.rideId, acceptedRide, driverCpf);
      await rideRef.set({
        pagamento: {
          provider: 'mercadopago',
          preferenceId: payment.preferenceId,
          initPoint: payment.initPoint,
          sandboxInitPoint: payment.sandboxInitPoint,
          status: 'preference_created',
          total: payment.total,
          appFee: payment.appFee,
          driverAmount: payment.driverAmount,
          cobrancaDividaApp: payment.cobrancaDividaApp || 0,
          criadoEm: admin.firestore.FieldValue.serverTimestamp()
        },
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
    } catch (paymentError) {
      console.error('ride driver mercado pago preference failed; using owner automatic fallback', paymentError);
      try {
        payment = await createOwnerRidePaymentPreference(req.params.rideId, acceptedRide, driverCpf);
        await rideRef.set({
          pagamento: {
            provider: 'mercadopago',
            receiver: 'motoja_owner',
            preferenceId: payment.preferenceId,
            initPoint: payment.initPoint,
            sandboxInitPoint: payment.sandboxInitPoint,
            status: 'preference_created',
            total: payment.total,
            appFee: payment.appFee,
            driverAmount: payment.driverAmount,
            ownerFallback: true,
            fallbackReason: paymentError.code || paymentError.message || 'driver_mercadopago_indisponivel',
            criadoEm: admin.firestore.FieldValue.serverTimestamp()
          },
          atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
      } catch (ownerPaymentError) {
        console.error('ride owner mercado pago fallback failed; releasing ride', ownerPaymentError);
        await rideRef.set({
          status: 'pendente',
          motoboy: admin.firestore.FieldValue.delete(),
          motoboyCpf: admin.firestore.FieldValue.delete(),
          motoboyCnh: admin.firestore.FieldValue.delete(),
          motoboyTelefone: admin.firestore.FieldValue.delete(),
          motoboyFoto: admin.firestore.FieldValue.delete(),
          aceitaEm: admin.firestore.FieldValue.delete(),
          clienteAvisadoEm: admin.firestore.FieldValue.delete(),
          clienteAvisadoPor: admin.firestore.FieldValue.delete(),
          rastreamentoAtivo: false,
          pagamento: {
            provider: 'mercadopago',
            status: 'preference_failed',
            erro: ownerPaymentError.code || ownerPaymentError.message || 'mercadopago_indisponivel',
            atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
          },
          atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
        ownerPaymentError.status = ownerPaymentError.status || 503;
        driverAvailability.job('rides', req.params.rideId, 'pendente');
        driverAvailabilitySocket.publish(driverCpf);
        ownerPaymentError.code = ownerPaymentError.code || 'mercadopago_indisponivel';
        throw ownerPaymentError;
      }
    }

    if (payment?.initPoint) {
      notifyClientRideAccepted(rideRef, {
        ...acceptedRide,
        motoboy: driver.nome || req.body.driverName || '',
        motoboyCpf: driverCpf,
        pagamento: { initPoint: payment.initPoint }
      }).catch((error) => console.error('ride accepted client whatsapp failed', rideRef.id, error));
    }
    notifyStandaloneRecipientCode({ ...acceptedRide, motoboy: driver.nome || req.body.driverName || '' })
      .catch((error) => console.error('standalone delivery code whatsapp failed', rideRef.id, error));

    res.json({
      ok: true,
      payment,
      job: privateDriverJob(serializeFirestore({
        id: rideRef.id,
        ...acceptedRide,
        status: 'aceita',
        motoboy: driver.nome || req.body.driverName || '',
        motoboyCpf: driverCpf,
        motoboyCnh: driver.cnh || '',
        motoboyTelefone: driver.telefone || '',
        motoboyFoto: driver.fotoMotoboy || '',
        clienteAvisadoEm: { seconds: Math.floor(Date.now() / 1000), nanoseconds: 0 },
        rastreamentoAtivo: true,
        pagamento: payment ? {
          provider: 'mercadopago',
          preferenceId: payment.preferenceId,
          initPoint: payment.initPoint,
          sandboxInitPoint: payment.sandboxInitPoint,
          status: 'preference_created',
          total: payment.total,
          appFee: payment.appFee,
          driverAmount: payment.driverAmount
        } : acceptedRide?.pagamento || null
      }))
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/companies/me/active-deliveries', assertCompany, assertCompanyApproved, async (req, res, next) => {
  try {
    const snapshot = await activeJobsSnapshot('entregas', (job) => job.empresaId === req.companyId && ['pendente', 'aceita', 'retirada'].includes(job.status),
      () => db.collection('entregas')
        .where('empresaId', '==', req.companyId)
        .where('status', 'in', ['pendente', 'aceita', 'retirada'])
        .limit(100)
        .get());
    const deliveries = snapshot.docs
      .map((docSnap) => {
        const data = docSnap.data() || {};
        const location = liveLocationFor(docSnap.ref.path, data.motoboyLocalizacao);
        return serializeFirestore({ id: docSnap.id, ...data, ...(location ? { motoboyLocalizacao: location } : {}) });
      })
      .filter((delivery) => delivery.status === 'pendente' || delivery.status === 'aceita' || delivery.status === 'retirada')
      .sort((a, b) => Number(timestampMs(b.aceitaEm || b.criadaEm)) - Number(timestampMs(a.aceitaEm || a.criadaEm)));
    return res.json({ ok: true, deliveries });
  } catch (error) {
    return next(error);
  }
});

// Compatibility for installed clients that still use the previous read-only status route.
app.get('/api/drivers/:cpf/mercadopago/status', async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.params.cpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    const snap = await db.collection('motoboys').doc(driverCpf).get();
    if (!snap.exists) return res.status(404).json({ error: 'motoboy_nao_encontrado' });
    const driver = snap.data() || {};
    return res.json({
      ok: true,
      connected: !!driver.mercadoPago?.accessToken,
      legacyClient: true
    });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/deliveries/:deliveryId/pickup', async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.body.driverCpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    await getDriverWithProof(driverCpf, req.body);

    const deliveryRef = db.collection('entregas').doc(req.params.deliveryId);
    let companyId = '';
    await db.runTransaction(async (tx) => {
      const deliverySnap = await tx.get(deliveryRef);
      if (!deliverySnap.exists) {
        const error = new Error('Entrega nao encontrada.');
        error.status = 404;
        throw error;
      }
      const delivery = deliverySnap.data();
      if (onlyDigits(delivery.motoboyCpf) !== driverCpf) {
        const error = new Error('Entrega nao pertence ao motoboy.');
        error.status = 409;
        error.code = 'entrega_nao_pertence_ao_motoboy';
        throw error;
      }
      if (delivery.tipo === 'servico_exclusivo') {
        const error = new Error('Servico exclusivo nao usa rastreamento por retirada.');
        error.status = 409;
        error.code = 'servico_exclusivo_sem_rastreamento';
        throw error;
      }
      if (delivery.status !== 'aceita' && delivery.status !== 'retirada') {
        const error = new Error('Esta entrega nao pode iniciar o rastreamento.');
        error.status = 409;
        error.code = 'entrega_nao_esta_aceita';
        throw error;
      }
      if (protectedDelivery(delivery) && (!delivery.retiradaLiberadaEm || delivery.conclusaoStatus)) {
        const error = new Error('Peça à loja para confirmar a retirada no app da empresa.'); error.status = 409; throw error;
      }
      companyId = onlyDigits(delivery.empresaId || delivery.telefoneEmpresa);
      if (delivery.status === 'aceita') {
        tx.update(deliveryRef, {
          status: 'retirada',
          retiradaConfirmadaEm: admin.firestore.FieldValue.serverTimestamp(),
          rastreamentoAtivo: true,
          atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
        });
      }
    });

    emitDeliveryTracking(companyId, {
      deliveryId: req.params.deliveryId,
      status: 'retirada',
      rastreamentoAtivo: true
    });
    return res.json({ ok: true, status: 'retirada', tracking: true });
  } catch (error) {
    return next(error);
  }
});

// GPS ao vivo: a posicao vai na hora para quem acompanha (status do cliente, painel da loja),
// mas so e gravada no banco a cada 60 s por servico (antes 20 s; e antes disso ~8 s por motoboy).
// A gravacao serve so para quem abre depois de o servidor reiniciar; o "ao vivo" vem da memoria.
const LIVE_LOCATION_PERSIST_MS = 60000;
const liveLocations = new Map();

function liveLocationFor(path, stored) {
  const live = liveLocations.get(path);
  if (!live?.location) return stored || null;
  const storedMs = Number(stored?.serverTimestampMs || 0);
  return Number(live.location.serverTimestampMs || 0) >= storedMs ? live.location : stored;
}

function withLiveLocation(payload, path) {
  if (!payload?.motoboyLocalizacao && !payload?.rastreamentoAtivo) return payload;
  const live = liveLocations.get(path);
  if (!live?.location || payload.rastreamentoAtivo !== true || payload.status !== 'aceita') return payload;
  const location = liveLocationFor(path, payload.motoboyLocalizacao);
  return location === payload.motoboyLocalizacao ? payload : { ...payload, motoboyLocalizacao: serializeFirestore(location) };
}

async function saveTrackedLocation(ref, driverCpf, body, isDelivery) {
  const path = ref.path;
  const live = liveLocations.get(path);
  if (live && live.driverCpf === driverCpf && Date.now() - live.persistedAt < LIVE_LOCATION_PERSIST_MS) {
    const result = validateLocation(body, live.location);
    if (result.error) {
      const error = new Error(result.error);
      error.status = 422;
      throw error;
    }
    if (result.ignored) return result;
    // Chegou no embarque: grava na hora (some o "Cancelar motoboy" para o cliente e fica a prova
    // de que o GPS passou no embarque, usada para finalizar).
    const chegou = !isDelivery && !live.chegou && reachedPickup(live.job, result.location);
    if (!chegou) {
      live.location = result.location;
      return { ...result, companyId: live.companyId, motoboy: live.motoboy, status: live.status, live: true };
    }
  }
  // Economia do banco: com o espelho ao vivo (sem gravacao recente nessa colecao), confere a
  // corrida/entrega pela memoria e so grava; antes lia o documento a cada gravacao do GPS.
  const liveName = isDelivery ? 'entregas' : 'corridas';
  const usarEspelho = ref.parent?.id === liveName && liveJobs.ready(liveName);
  const saved = await db.runTransaction(async (tx) => {
    const snap = usarEspelho ? (liveJobs.doc(liveName, ref.id) || { data: () => null }) : await tx.get(ref);
    const job = snap.data();
    if (!job || onlyDigits(job.motoboyCpf) !== driverCpf ||
        !(isDelivery ? ['aceita', 'retirada'] : ['aceita']).includes(job.status) ||
        job.rastreamentoAtivo === false || (!isDelivery && !job.clienteAvisadoEm)) {
      const error = new Error('rastreamento_nao_ativo');
      error.status = 409;
      throw error;
    }
    const result = validateLocation(body, job.motoboyLocalizacao);
    if (result.error) {
      const error = new Error(result.error);
      error.status = 422;
      throw error;
    }
    if (result.ignored) return result;
    tx.update(ref, {
      motoboyLocalizacao: result.location,
      // Mototaxi: o GPS perto da saida marca que o motoboy chegou (some o "Cancelar motoboy").
      ...(!isDelivery && !job.motoboyChegouEm && reachedPickup(job, result.location) ? { motoboyChegouEm: admin.firestore.FieldValue.serverTimestamp(), motoboyChegouEmMs: Date.now(), motoboyChegouPor: 'gps' } : {}),
      ...(!isDelivery && !job.embarqueGpsEmMs && reachedPickup(job, result.location) ? { embarqueGpsEmMs: Date.now() } : {}),
      localizacaoAtualizadaEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    });
    return { ...result, companyId: job.empresaId || job.telefoneEmpresa, motoboy: job.motoboy || '', status: job.status,
      job: { origemLat: job.origemLat, origemLon: job.origemLon },
      chegou: isDelivery || !!job.embarqueGpsEmMs || reachedPickup(job, result.location) };
  });
  if (saved?.location && !saved.ignored) {
    liveLocations.set(path, { driverCpf, location: saved.location, persistedAt: Date.now(), companyId: saved.companyId, motoboy: saved.motoboy, status: saved.status, job: saved.job, chegou: saved.chegou });
    if (liveLocations.size > 3000) liveLocations.delete(liveLocations.keys().next().value);
  }
  return saved;
}

app.post('/api/deliveries/:deliveryId/location', async (req, res, next) => {
  try {
    const validation = validateLocation(req.body);
    if (validation.error) return res.status(422).json({ error: validation.error, message: validation.error });
    const driverCpf = onlyDigits(req.body.driverCpf);
    const latitude = Number(req.body.latitude);
    const longitude = Number(req.body.longitude);
    const accuracy = Math.max(0, Number(req.body.accuracy || 0));
    const clientTimestamp = Number(req.body.timestamp || Date.now());
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      return res.status(400).json({ error: 'coordenadas_invalidas' });
    }
    if (!Number.isFinite(clientTimestamp) || Math.abs(Date.now() - clientTimestamp) > 5 * 60 * 1000) {
      return res.status(400).json({ error: 'localizacao_fora_do_tempo' });
    }
    await getDriverWithProof(driverCpf, req.body);

    const deliveryRef = db.collection('entregas').doc(req.params.deliveryId);
    let result;
    try {
      result = await saveTrackedLocation(deliveryRef, driverCpf, req.body, true);
    } catch (error) {
      // Entrega do MotoJá Food: o app Android (tela apagada, Waze aberto) manda a posição por aqui;
      // ela vai para o mapa do cliente no Food. Pedido entregue/cancelado ou de outro motoboy = 409
      // (o app para de mandar); posição ruim = 422 (o app continua).
      if (error.status !== 409 || !ehPedidoFood(req.params.deliveryId) || !foodConfigurado()) throw error;
      const motoboy = await motoboyDoFood(req.body);
      try {
        await chamarFood(`deliveries/${req.params.deliveryId}/location`, { ...motoboy, ...posicaoParaFood(req.body) });
      } catch (foodError) {
        if (foodError.status === 403 || foodError.status === 404) return res.status(409).json({ error: 'rastreamento_nao_ativo' });
        if (foodError.status >= 400 && foodError.status < 500) return res.status(422).json({ error: 'posicao_recusada', message: foodError.message });
        throw foodError;
      }
      return res.json({ ok: true, food: true });
    }
    if (result.ignored) return res.json({ ok: true, ignored: result.ignored });
    emitDeliveryTracking(result.companyId, {
      deliveryId: deliveryRef.id,
      status: result.status || 'retirada',
      rastreamentoAtivo: true,
      motoboy: result.motoboy,
      location: result.location
    });
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/deliveries/:deliveryId/accept', async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.body.driverCpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });

    const driver = await getDriverWithProof(driverCpf, req.body);
    if (driverTermsMissing(driver)) throw driverTermsError();
    const deliveryRef = db.collection('entregas').doc(req.params.deliveryId);

    let companyId = '';
    let acceptedDelivery = null;
    let alreadyAccepted = false;
    await db.runTransaction(async (tx) => {
      const deliverySnap = await tx.get(deliveryRef);
      if (!deliverySnap.exists) {
        const error = new Error('Entrega nao encontrada.');
        error.status = 404;
        throw error;
      }

      const delivery = deliverySnap.data();
      acceptedDelivery = delivery;
      companyId = onlyDigits(delivery.empresaId || delivery.telefoneEmpresa);
      if (delivery.status === 'aceita' && onlyDigits(delivery.motoboyCpf) === driverCpf) {
        alreadyAccepted = true;
        return;
      }
      if (delivery.status !== 'pendente') {
        const error = new Error(`Entrega ja foi aceita por ${delivery.motoboy || 'outro motoboy'}.`);
        error.status = 409;
        throw error;
      }
      if (deliveryReservedForOther(delivery, driverCpf)) {
        const error = new Error('Esta entrega e do plano de uma empresa e esta reservada para outro motoboy escolhido pelo dono.');
        error.status = 403;
        error.code = 'entrega_reservada_motoboy_plano';
        throw error;
      }
      const deliveryCity = deliveryOperatingCity(delivery);
      if (onlyDigits(delivery.motoboyExclusivoCpf) !== driverCpf && !driverRideCities(driver)[deliveryCity]) {
        const error = new Error(`Esta entrega e de ${rideCityLabel(deliveryCity)}. Voce recebe servicos da cidade onde o seu GPS esta.`);
        error.status = 403;
        error.code = 'cidade_desativada';
        throw error;
      }
      if (onlyDigits(delivery.motoboyExclusivoCpf) !== driverCpf && !driverServices(driver).entrega) {
        const error = new Error('Ligue "Entregas" no início do app para aceitar entregas.');
        error.status = 403;
        error.code = 'servico_desativado';
        throw error;
      }

      tx.update(deliveryRef, {
        status: 'aceita',
        motoboy: driver.nome || req.body.driverName || '',
        motoboyCpf: driverCpf,
        motoboyCnh: driver.cnh || '',
        motoboyTelefone: driver.telefone || '',
        motoboyFoto: driver.fotoMotoboy || '',
        aceitaEm: admin.firestore.FieldValue.serverTimestamp(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      });
    });

    if (alreadyAccepted) {
      return res.json({
        ok: true,
        alreadyAccepted: true,
        job: privateDriverJob(serializeFirestore({ id: deliveryRef.id, ...acceptedDelivery }))
      });
    }

    emitDeliveryTracking(companyId, {
      deliveryId: req.params.deliveryId,
      status: 'aceita',
      rastreamentoAtivo: false
    });
    res.json({
      ok: true,
      job: privateDriverJob(serializeFirestore({
        id: deliveryRef.id,
        ...acceptedDelivery,
        status: 'aceita',
        motoboy: driver.nome || req.body.driverName || '',
        motoboyCpf: driverCpf,
        motoboyCnh: driver.cnh || '',
        motoboyTelefone: driver.telefone || '',
        motoboyFoto: driver.fotoMotoboy || ''
      }))
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/rides/:rideId/notify-client', async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.body.driverCpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    await getDriverWithProof(driverCpf, req.body);

    const rideRef = db.collection('corridas').doc(req.params.rideId);
    // Confere e marca o aviso numa transacao: a corrida nao pode ser reaberta
    // (nem passar para outro motoboy) entre a conferencia e a gravacao.
    let ride = null;
    let notFound = false;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(rideRef);
      if (!snap.exists) { notFound = true; return; }
      const current = snap.data() || {};
      if (current.status !== 'aceita' || onlyDigits(current.motoboyCpf) !== driverCpf) return;
      ride = current;
      if (!current.clienteAvisadoEm) {
        tx.set(rideRef, {
          clienteAvisadoEm: admin.firestore.FieldValue.serverTimestamp(),
          clienteAvisadoPor: current.motoboy || '',
          rastreamentoAtivo: true,
          atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
      }
    });
    if (notFound) return res.status(404).json({ error: 'corrida_nao_encontrada' });
    if (!ride) {
      return res.status(409).json({ error: 'corrida_nao_pertence_ao_motoboy', message: 'Esta corrida nao esta mais com voce: o tempo para avisar o cliente acabou ou ela foi cancelada.' });
    }

    const driverUrl = rideTrackingUrl(req.params.rideId);
    const standalone = isStandaloneDelivery(ride);
    let recipientNotice = null;
    if (standalone && !ride.clienteAvisadoEm && ride.telefoneRecebedor && ride.codigoEntrega) {
      const recipientMessage = `Ola, ${ride.nomeRecebedor || 'tudo bem'}! ${ride.nome || 'Alguem'} enviou uma entrega para voce pela Nexus MotoJa: ${ride.itemEntrega || 'encomenda'}.\n\nO motoboy ${ride.motoboy || 'MotoJa'} ja esta a caminho.\n\nSeu codigo de entrega e ${ride.codigoEntrega}. Passe o codigo para o motoboy somente quando receber a encomenda.`;
      // O motoboy espera esta resposta para abrir o WhatsApp: nunca travar por mais de 8 s.
      recipientNotice = await Promise.race([
        sendEvolutionText(`55${ride.telefoneRecebedor}`, recipientMessage),
        new Promise((resolve) => setTimeout(() => resolve({ sent: false, reason: 'timeout' }), 8000))
      ]).catch((error) => {
        console.error('standalone delivery code whatsapp failed', error);
        return { sent: false };
      });
    }
    const message = standalone
      ? `Ola, ${ride.nome || 'cliente'}! Seu motoboy ${ride.motoboy || 'MotoJa Conchal'} aceitou a entrega e iniciou o trajeto com GPS.\n\nValor: ${money(ride.valor).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}\nBuscar em: ${ride.origem || '-'}\nEntregar em: ${ride.destino || '-'}\nQuem recebe: ${ride.nomeRecebedor || '-'}${driverUrl ? `\n\nAcompanhe a foto e a localizacao do motoboy ao vivo:\n${driverUrl}` : ''}\n\nCodigo de entrega: ${ride.codigoEntrega || '-'}. ${recipientNotice?.sent ? 'Ele tambem foi enviado no WhatsApp de quem recebe.' : 'Envie esse codigo para quem recebe.'} O motoboy so finaliza com esse codigo.\n\n${ridePaymentInstructions(ride)}`
      : `Ola, ${ride.nome || 'cliente'}! Seu motoboy ${ride.motoboy || 'MotoJa Conchal'} aceitou a corrida e iniciou o trajeto com GPS.\n\nValor: ${money(ride.valor).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}\nOrigem: ${ride.origem || '-'}\nDestino: ${ride.destino || '-'}${driverUrl ? `\n\nAcompanhe a foto e a localizacao do motoboy ao vivo:\n${driverUrl}` : ''}\n\n${ridePaymentInstructions(ride)}`;

    // O WhatsApp do cliente nao vai para o motoboy: a conversa e pelo chat do app.
    void message;
    res.json({ ok: true, whatsapp: '' });
  } catch (error) {
    next(error);
  }
});

app.post('/api/rides/:rideId/cancel', async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.body.driverCpf);
    const reason = String(req.body.reason || '').trim().slice(0, 300);
    if (driverCpf.length !== 11 || !reason) {
      return res.status(400).json({ error: 'cpf_e_motivo_obrigatorios' });
    }
    await getDriverWithProof(driverCpf, req.body);

    const rideRef = db.collection('corridas').doc(req.params.rideId);
    const rideSnap = await rideRef.get();
    if (!rideSnap.exists) return res.status(404).json({ error: 'corrida_nao_encontrada' });

    const ride = rideSnap.data();
    if (onlyDigits(ride.motoboyCpf) !== driverCpf) {
      return res.status(409).json({ error: 'corrida_nao_pertence_ao_motoboy' });
    }
    if (ride.status === 'finalizada') {
      return res.status(409).json({ error: 'corrida_ja_finalizada' });
    }

    await rideRef.set({
      status: 'cancelada',
      rastreamentoAtivo: false,
      motoboyLocalizacao: admin.firestore.FieldValue.delete(),
      localizacaoAtualizadaEm: admin.firestore.FieldValue.delete(),
      motivoCancelamento: reason,
      canceladoPor: ride.motoboy || '',
      canceladoPorCpf: driverCpf,
      canceladoEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    const message = `Ola, ${ride.nome || 'cliente'}. O motoboy ${ride.motoboy || 'MotoJa Conchal'} cancelou a corrida.\n\nMotivo: ${reason}\n\nPor favor, peca uma nova corrida pelo app.`;
    const number = clientWhatsappNumber(ride);
    if (number) sendEvolutionText(number, message).catch((error) => console.error('ride cancel client whatsapp failed', rideRef.id, error));
    res.json({ ok: true, whatsapp: '' });
  } catch (error) {
    next(error);
  }
});

app.post('/api/deliveries/:deliveryId/cancel', async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.body.driverCpf);
    const reason = String(req.body.reason || '').trim().slice(0, 300);
    if (driverCpf.length !== 11 || !reason) {
      return res.status(400).json({ error: 'cpf_e_motivo_obrigatorios' });
    }
    await getDriverWithProof(driverCpf, req.body);

    const deliveryRef = db.collection('entregas').doc(req.params.deliveryId);
    const deliverySnap = await deliveryRef.get();
    if (!deliverySnap.exists) return res.status(404).json({ error: 'entrega_nao_encontrada' });

    const delivery = deliverySnap.data();
    if (onlyDigits(delivery.motoboyCpf) !== driverCpf) {
      return res.status(409).json({ error: 'entrega_nao_pertence_ao_motoboy' });
    }
    if (delivery.status === 'finalizada') {
      return res.status(409).json({ error: 'entrega_ja_finalizada' });
    }
    await releaseDeliveryReservation(deliveryRef, 'cancelada', {
      motivoCancelamento: reason,
      canceladoPor: delivery.motoboy || '',
      canceladoPorCpf: driverCpf,
      canceladoEm: admin.firestore.FieldValue.serverTimestamp(),
    });

    emitDeliveryTracking(delivery.empresaId || delivery.telefoneEmpresa, {
      deliveryId: deliveryRef.id,
      status: 'cancelada',
      rastreamentoAtivo: false
    });
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.post('/api/rides/:rideId/finish', async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.body.driverCpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    await getDriverWithProof(driverCpf, req.body);

    const rideRef = db.collection('corridas').doc(req.params.rideId);
    let wrongDeliveryCode = false;
    let attemptsUsed = 0;
    let arrivalNeeded = null;
    let wrongArrivalCode = false;
    let arrivalAttempts = 0;
    await db.runTransaction(async (tx) => {
      wrongDeliveryCode = false;
      arrivalNeeded = null;
      wrongArrivalCode = false;
      const rideSnap = await tx.get(rideRef);
      if (!rideSnap.exists) {
        const error = new Error('Corrida nao encontrada.');
        error.status = 404;
        error.code = 'corrida_nao_encontrada';
        throw error;
      }
      const ride = rideSnap.data() || {};
      if (onlyDigits(ride.motoboyCpf) !== driverCpf) {
        const error = new Error('Corrida nao pertence ao motoboy.');
        error.status = 409;
        error.code = 'corrida_nao_pertence_ao_motoboy';
        throw error;
      }
      if (ride.status === 'finalizada') {
        const error = new Error('Corrida ja finalizada.');
        error.status = 409;
        error.code = 'corrida_ja_finalizada';
        throw error;
      }
      if (!ride.clienteAvisadoEm) {
        const error = new Error('Avise o cliente antes de finalizar.');
        error.status = 409;
        error.code = 'avise_o_cliente_antes_de_finalizar';
        throw error;
      }
      if (ride.status === 'cancelada') {
        const error = new Error('Corrida cancelada.');
        error.status = 409;
        error.code = 'corrida_cancelada';
        throw error;
      }
      // Entrega avulsa: o codigo de quem recebeu e conferido antes do pagamento, para o
      // motoboy saber na hora se o codigo esta certo e o que ainda falta.
      if (isStandaloneDelivery(ride)) {
        attemptsUsed = Number(ride.tentativasCodigoEntrega || 0);
        if (attemptsUsed >= STANDALONE_DELIVERY_CODE_MAX_ATTEMPTS) {
          const error = new Error('Codigo de entrega bloqueado por tentativas erradas. Fale com o suporte MotoJa.');
          error.status = 423;
          error.code = 'codigo_entrega_bloqueado';
          throw error;
        }
        if (!ride.codigoEntrega || onlyDigits(req.body.codigoEntrega) !== ride.codigoEntrega) {
          wrongDeliveryCode = true;
          return;
        }
      }
      // Mototaxi: so finaliza a corrida que aconteceu (GPS no embarque e no destino) ou com o
      // codigo de chegada que so o cliente tem. Sem isso, dava para receber sem levar ninguem.
      let provaChegada = null;
      if (!isStandaloneDelivery(ride)) {
        const prova = provaPorGps(ride, liveLocationFor(rideRef.path, ride.motoboyLocalizacao), Date.now());
        if (prova.ok) {
          provaChegada = { finalizadaPor: 'gps', distanciaDestinoFinalM: prova.distanciaM };
        } else {
          arrivalAttempts = Number(ride.tentativasCodigoChegada || 0);
          if (arrivalAttempts >= CODIGO_CHEGADA_TENTATIVAS) {
            const error = new Error('Codigo de chegada bloqueado por tentativas erradas. Fale com o suporte MotoJa.');
            error.status = 423;
            error.code = 'codigo_chegada_bloqueado';
            throw error;
          }
          const digitado = onlyDigits(req.body.codigoChegada);
          if (!digitado || !ride.codigoChegada) {
            arrivalNeeded = { prova, gerarCodigo: !ride.codigoChegada };
            return;
          }
          if (digitado !== ride.codigoChegada) {
            wrongArrivalCode = true;
            return;
          }
          provaChegada = { finalizadaPor: 'codigo_chegada', ...(Number.isFinite(prova.distanciaM) ? { distanciaDestinoFinalM: prova.distanciaM } : {}) };
        }
      }
      if (ride.pagamento?.status !== 'approved' || ride.pagamento?.valido === false) {
        const error = new Error(isStandaloneDelivery(ride)
          ? 'Codigo de entrega certo. Falta o pagamento: peca para quem pediu pagar pelo link do Mercado Pago ou pelo cartao salvo no app e toque em Finalizar de novo.'
          : 'Pagamento ainda nao aprovado.');
        error.status = 409;
        error.code = 'pagamento_ainda_nao_aprovado';
        error.codigoConferido = isStandaloneDelivery(ride) || undefined;
        throw error;
      }

      const split = rideSplitAmounts(ride.pagamento?.total || ride.valor, ride.km, timestampMs(ride.criadaEm));
      const event = driverEarningEvent('corrida', rideRef.id, { ...ride, ganhoMotoboy: split.driverAmount });
      await recordDriverEarning(tx, driverCpf, event);
      tx.set(rideRef, {
        status: 'finalizada',
        rastreamentoAtivo: false,
        motoboyLocalizacao: admin.firestore.FieldValue.delete(),
        localizacaoAtualizadaEm: admin.firestore.FieldValue.delete(),
        finalizadaEm: admin.firestore.FieldValue.serverTimestamp(),
        ganhoContabilizadoEm: admin.firestore.FieldValue.serverTimestamp(),
        ganhoMotoboy: split.driverAmount,
        ganhoApp: split.appFee,
        percentualMotoboy: split.driverPercent,
        percentualApp: split.appPercent,
        valorMotoboy: split.driverAmount,
        valorApp: split.appFee,
        ...(provaChegada || {}),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
    });

    if (arrivalNeeded) {
      // Corrida aceita antes desta trava: cria o codigo agora (o cliente ve no app em segundos).
      if (arrivalNeeded.gerarCodigo) {
        await rideRef.set({ codigoChegada: codigoChegada(), atualizadaEm: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
        rideStatusCache.delete(rideRef.id);
      }
      return res.status(409).json({
        error: 'confirme_chegada_no_destino',
        precisaCodigoChegada: true,
        motivo: arrivalNeeded.prova.motivo,
        message: mensagemSemProva(arrivalNeeded.prova)
      });
    }
    if (wrongArrivalCode) {
      await rideRef.set({
        tentativasCodigoChegada: admin.firestore.FieldValue.increment(1),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      const restantes = Math.max(0, CODIGO_CHEGADA_TENTATIVAS - arrivalAttempts - 1);
      return res.status(409).json({
        error: 'codigo_chegada_invalido',
        precisaCodigoChegada: true,
        tentativasRestantes: restantes,
        message: restantes
          ? `Código de chegada incorreto. Confira os 4 números no app do cliente (restam ${restantes} tentativa${restantes > 1 ? 's' : ''}).`
          : 'Código de chegada incorreto. As tentativas acabaram: fale com o suporte MotoJá.'
      });
    }

    if (wrongDeliveryCode) {
      await rideRef.set({
        tentativasCodigoEntrega: admin.firestore.FieldValue.increment(1),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      const restantes = Math.max(0, STANDALONE_DELIVERY_CODE_MAX_ATTEMPTS - attemptsUsed - 1);
      return res.status(409).json({
        error: 'codigo_entrega_invalido',
        tentativasRestantes: restantes,
        message: restantes
          ? `Codigo de entrega incorreto. Confira os 4 numeros com quem recebeu a encomenda (restam ${restantes} tentativa${restantes > 1 ? 's' : ''}).`
          : 'Codigo de entrega incorreto. As tentativas acabaram: fale com o suporte MotoJa.'
      });
    }

    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.post('/api/admin/deliveries/:deliveryId/force-finish', assertOwner, async (req, res, next) => {
  try {
    const reason = String(req.body.reason || '').trim().slice(0, 250);
    const manualDriverCpf = onlyDigits(req.body.driverCpf);
    const requestedValue = money(req.body.valor);
    if (!reason) return res.status(400).json({ error: 'motivo_obrigatorio', message: 'Informe o motivo para finalizar pelo painel.' });
    const deliveryRef = db.collection('entregas').doc(String(req.params.deliveryId || ''));

    await db.runTransaction(async (tx) => {
      const deliverySnap = await tx.get(deliveryRef);
      if (!deliverySnap.exists) {
        const error = new Error('Entrega nao encontrada.');
        error.status = 404;
        throw error;
      }
      const delivery = deliverySnap.data();
      if (delivery.status === 'finalizada' || delivery.saldoDebitadoEm) {
        const error = new Error('Entrega ja foi finalizada ou debitada.');
        error.status = 409;
        throw error;
      }

      let driverCpf = onlyDigits(delivery.motoboyCpf);
      let driverData = null;
      if (driverCpf.length === 11) {
        driverData = {
          nome: delivery.motoboy || '',
          cpf: driverCpf,
          cnh: delivery.motoboyCnh || '',
          telefone: onlyDigits(delivery.motoboyTelefone),
          fotoMotoboy: delivery.motoboyFoto || ''
        };
      } else {
        if (manualDriverCpf.length !== 11) {
          const error = new Error('Informe o CPF do motoboy cadastrado que fez esta entrega.');
          error.status = 400;
          throw error;
        }
        const driverSnap = await tx.get(db.collection('motoboys').doc(manualDriverCpf));
        if (!driverSnap.exists) {
          const error = new Error('Motoboy nao cadastrado. Cadastre o motoboy antes de finalizar esta entrega.');
          error.status = 404;
          throw error;
        }
        const foundDriver = driverSnap.data() || {};
        driverCpf = manualDriverCpf;
        driverData = {
          nome: cleanText(foundDriver.nome || ''),
          cpf: driverCpf,
          cnh: onlyDigits(foundDriver.cnh),
          telefone: onlyDigits(foundDriver.telefone),
          fotoMotoboy: foundDriver.fotoMotoboy || ''
        };
      }

      const valorOriginal = money(delivery.saldoReservado || delivery.valor || 0);
      if (protectedDelivery(delivery)) {
        completionReason(reason);
        if (!['aceita','retirada'].includes(delivery.status)) { const error = new Error('Entrega não está disponível para conclusão.'); error.status = 409; throw error; }
        if (requestedValue > 0 && requestedValue !== valorOriginal) { const error = new Error('A conclusão protegida usa o valor reservado da chamada.'); error.status = 409; throw error; }
      }
      const valor = protectedDelivery(delivery) ? valorOriginal : requestedValue > 0 ? requestedValue : valorOriginal;
      const companyRef = companyRefFromPhone(delivery.empresaId || delivery.telefoneEmpresa);
      if (!companyRef || valor <= 0 || valor > 5000) {
        const error = new Error('Dados de saldo da empresa invalidos.');
        error.status = 409;
        throw error;
      }

      const companySnap = await tx.get(companyRef);
      const balance = companyBalance(companySnap.exists ? companySnap.data() : {});
      if (balance.saldo < valor) {
        const error = new Error('Saldo total insuficiente para abater esta entrega.');
        error.status = 409;
        throw error;
      }

      if (protectedDelivery(delivery) && (balance.reservado < valor || balance.saldo < balance.reservado)) {
        const error = new Error('Saldo ou reserva insuficiente. Regularize a conta antes de concluir.'); error.status = 409; throw error;
      }
      const wasReserved = !delivery.saldoLiberadoEm;
      const nextSaldo = money(balance.saldo - valor);
      const nextReserved = wasReserved ? money(Math.max(0, balance.reservado - valor)) : balance.reservado;
      const adjustedDelivery = { ...delivery, valor, saldoReservado: valor };
      const split = deliverySplit(adjustedDelivery);
      const performedAtMs = manualDeliveryPerformedAtMs(delivery);
      const performedAt = admin.firestore.Timestamp.fromMillis(performedAtMs);
      const earningEvent = driverEarningEvent(
        'entrega',
        deliveryRef.id,
        { ...adjustedDelivery, ganhoMotoboy: split.driverAmount },
        performedAtMs
      );
      await recordDriverEarning(tx, driverCpf, earningEvent);

      tx.set(companyRef, {
        saldo: nextSaldo,
        reservado: nextReserved,
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });

      tx.set(ledgerRef(companyRef.id), {
        tipo: 'debito',
        origem: 'entrega_finalizada_pelo_dono',
        entregaId: deliveryRef.id,
        valor,
        valorOriginal,
        motivo: reason,
        motoboy: driverData.nome,
        motoboyCpf: driverCpf,
        saldoAntes: balance.saldo,
        saldoDepois: nextSaldo,
        reservadoAntes: balance.reservado,
        reservadoDepois: nextReserved,
        competenciaEm: performedAt,
        criadoEm: admin.firestore.FieldValue.serverTimestamp()
      });

      tx.update(deliveryRef, {
        status: 'finalizada',
        ...(protectedDelivery(delivery) ? { conclusaoStatus: 'resolvida_dono', conclusaoResolvidaEm: admin.firestore.FieldValue.serverTimestamp() } : {}),
        rastreamentoAtivo: false,
        motoboyLocalizacao: admin.firestore.FieldValue.delete(),
        localizacaoAtualizadaEm: admin.firestore.FieldValue.delete(),
        valor,
        saldoReservado: valor,
        valorOriginalAntesAjuste: valor !== valorOriginal ? valorOriginal : admin.firestore.FieldValue.delete(),
        valorAjustadoPeloDonoEm: valor !== valorOriginal ? admin.firestore.FieldValue.serverTimestamp() : admin.firestore.FieldValue.delete(),
        motoboy: driverData.nome,
        motoboyCpf: driverCpf,
        motoboyCnh: driverData.cnh,
        motoboyTelefone: driverData.telefone,
        motoboyFoto: driverData.fotoMotoboy,
        finalizadaEm: performedAt,
        realizadaEm: performedAt,
        ganhoContabilizadoEm: admin.firestore.FieldValue.serverTimestamp(),
        finalizadaPeloDonoEm: admin.firestore.FieldValue.serverTimestamp(),
        finalizadaPeloDonoMotivo: reason,
        saldoDebitadoEm: admin.firestore.FieldValue.serverTimestamp(),
        ganhoMotoboy: split.driverAmount,
        ganhoApp: split.appFee,
        percentualMotoboy: split.driverPercent,
        percentualApp: split.appPercent,
        valorMotoboy: split.driverAmount,
        valorApp: split.appFee,
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      });
    });

    adminStateCache = null;
    const finishedDelivery = await deliveryRef.get();
    const finishedData = finishedDelivery.data() || {};
    emitDeliveryTracking(finishedData.empresaId || finishedData.telefoneEmpresa, {
      deliveryId: deliveryRef.id,
      status: 'finalizada',
      rastreamentoAtivo: false
    });
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

const deliveryConfirmationLimiter = rateLimit({ windowMs: 60 * 1000, max: 20, keyGenerator: req => req.companyId,
  standardHeaders: true, legacyHeaders: false, message: { message: 'Aguarde um minuto antes de tentar novamente.' } });

async function emitCompletionChange(ref) {
  const delivery = (await ref.get()).data() || {};
  adminStateCache = null;
  emitDeliveryTracking(delivery.empresaId || delivery.telefoneEmpresa, {
    deliveryId: ref.id, status: delivery.status, confirmacaoEmpresaVersao: delivery.confirmacaoEmpresaVersao || 0,
    retiradaLiberadaEm: serializeFirestore(delivery.retiradaLiberadaEm || null),
    conclusaoStatus: delivery.conclusaoStatus || '', contestacaoMotivo: delivery.contestacaoMotivo || '', rastreamentoAtivo: delivery.rastreamentoAtivo === true
  });
}

app.post('/api/companies/me/deliveries/:deliveryId/confirm-pickup', assertCompany, assertCompanyApproved, deliveryConfirmationLimiter, async (req, res, next) => {
  try {
    const ref = db.collection('entregas').doc(req.params.deliveryId);
    await db.runTransaction(async tx => {
      const snap = await tx.get(ref);
      if (!snap.exists) { const error = new Error('Entrega não encontrada.'); error.status = 404; throw error; }
      const delivery = snap.data(); assertCompanyDelivery(delivery, req.companyId);
      if (delivery.retiradaLiberadaEm) return;
      if (delivery.status !== 'aceita' || !delivery.motoboyCpf) { const error = new Error('Aguarde o motoboy aceitar para confirmar a retirada.'); error.status = 409; throw error; }
      tx.update(ref, { retiradaLiberadaEm: admin.firestore.FieldValue.serverTimestamp(), retiradaLiberadaPorEmpresa: req.companyId, atualizadaEm: admin.firestore.FieldValue.serverTimestamp() });
      tx.set(ref.collection('confirmacoes').doc('retirada_empresa'), { acao: 'confirmar_retirada', ator: req.companyId,
        motoboyCpf: delivery.motoboyCpf, quantidade: deliveryStopCount(delivery.paradas), criadoEm: admin.firestore.FieldValue.serverTimestamp() });
    });
    await emitCompletionChange(ref);
    res.json({ ok: true, message: 'Retirada confirmada. O motoboy pode iniciar o trajeto pelo app.' });
  } catch (error) { next(error); }
});

app.post('/api/companies/me/deliveries/:deliveryId/approve-completion', assertCompany, assertCompanyApproved, deliveryConfirmationLimiter, async (req, res, next) => {
  try {
    const ref = db.collection('entregas').doc(req.params.deliveryId);
    const snap = await ref.get();
    if (!snap.exists) { const error = new Error('Entrega não encontrada.'); error.status = 404; throw error; }
    assertCompanyDelivery(snap.data(), req.companyId);
    const result = await finishCompanyDelivery(ref, onlyDigits(snap.data().motoboyCpf), {}, req.companyId);
    await emitCompletionChange(ref);
    res.json({ ok: true, ...result, message: 'Entregas confirmadas. Saldo descontado e ganho registrado uma única vez.' });
  } catch (error) { next(error); }
});

async function contestCompanyDelivery(ref, reason, actor, companyId = '', driverCpf = '') {
  await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    if (!snap.exists) { const error = new Error('Entrega não encontrada.'); error.status = 404; throw error; }
    const delivery = snap.data();
    if (companyId) assertCompanyDelivery(delivery, companyId);
    else if (!protectedDelivery(delivery) || onlyDigits(delivery.motoboyCpf) !== driverCpf) { const error = new Error('Entrega não pertence ao motoboy.'); error.status = 404; throw error; }
    if (!deliveryHeld(delivery) || !['aceita','retirada'].includes(delivery.status)) { const error = new Error('Esta entrega não pode ser contestada.'); error.status = 409; throw error; }
    if (delivery.conclusaoStatus === 'contestada') return;
    tx.update(ref, { conclusaoStatus: 'contestada', contestacaoMotivo: reason, contestacaoPor: actor,
      contestadaEm: admin.firestore.FieldValue.serverTimestamp(), rastreamentoAtivo: false, atualizadaEm: admin.firestore.FieldValue.serverTimestamp() });
    tx.set(ref.collection('confirmacoes').doc('contestacao'), { acao: 'contestar', ator: actor, motivo: reason, criadoEm: admin.firestore.FieldValue.serverTimestamp() });
  });
  await emitCompletionChange(ref);
}

app.post('/api/companies/me/deliveries/:deliveryId/contest-completion', assertCompany, assertCompanyApproved, deliveryConfirmationLimiter, async (req, res, next) => {
  try {
    await contestCompanyDelivery(db.collection('entregas').doc(req.params.deliveryId), completionReason(req.body.reason), `empresa:${req.companyId}`, req.companyId);
    res.json({ ok: true, message: 'Problema registrado. O valor continua reservado para o dono conferir.' });
  } catch (error) { next(error); }
});

app.post('/api/deliveries/:deliveryId/problem', createRideLimiter, async (req, res, next) => {
  try {
    const cpf = onlyDigits(req.body.driverCpf); await getDriverWithProof(cpf, req.body);
    await contestCompanyDelivery(db.collection('entregas').doc(req.params.deliveryId), completionReason(req.body.reason), `motoboy:${cpf}`, '', cpf);
    res.json({ ok: true, message: 'Problema registrado para análise do dono. O saldo permanece reservado.' });
  } catch (error) { next(error); }
});

app.post('/api/admin/deliveries/:deliveryId/deny-completion', assertOwner, async (req, res, next) => {
  try {
    const reason = completionReason(req.body.reason);
    const ref = db.collection('entregas').doc(req.params.deliveryId);
    await releaseDeliveryReservation(ref, 'cancelada', { conclusaoStatus: 'recusada_dono', motivoCancelamento: reason,
      resolucaoDono: { motivo: reason }, conclusaoResolvidaEm: admin.firestore.FieldValue.serverTimestamp() });
    await emitCompletionChange(ref);
    res.json({ ok: true, message: 'Conclusão recusada pelo dono. Reserva liberada sem registrar ganho.' });
  } catch (error) { next(error); }
});

// options.planAuto: entrega do plano aceita sozinha pelo motoboy fixo; o servidor
// finaliza sem retirada, GPS nem aprovacao da loja.
async function finishCompanyDelivery(deliveryRef, driverCpf, body = {}, approvalCompanyId = '', options = {}) {
    const planAuto = options.planAuto === true;
    return db.runTransaction(async (tx) => {
      const deliverySnap = await tx.get(deliveryRef);
      if (!deliverySnap.exists) {
        const error = new Error('Entrega nao encontrada.');
        error.status = 404;
        throw error;
      }

      const delivery = deliverySnap.data();
      if (onlyDigits(delivery.motoboyCpf) !== driverCpf) { const error = new Error('Entrega nao pertence ao motoboy.'); error.status = 409; throw error; }
      if (approvalCompanyId) {
        assertCompanyDelivery(delivery, approvalCompanyId);
        if (delivery.status === 'finalizada' && delivery.conclusaoStatus === 'aprovada_empresa') return { status: 'finalizada' };
        if (delivery.conclusaoStatus !== 'aguardando_empresa' || !delivery.retiradaLiberadaEm) {
          const error = new Error('A conclusão não está aguardando aprovação da empresa. Contestações precisam do dono.'); error.status = 409; throw error;
        }
      }
      if (planAuto && (delivery.aceiteAutomaticoPlano !== true || onlyDigits(delivery.motoboyExclusivoCpf) !== driverCpf)) {
        const error = new Error('Entrega nao foi aceita automaticamente pelo motoboy do plano.'); error.status = 409; throw error;
      }
      if (protectedDelivery(delivery) && !approvalCompanyId && !planAuto) {
        if (!delivery.retiradaLiberadaEm) { const error = new Error('Peça à loja para confirmar a retirada no app da empresa.'); error.status = 409; throw error; }
        if (['aguardando_empresa','contestada'].includes(delivery.conclusaoStatus)) return { status: delivery.status, pendingApproval: true, conclusaoStatus: delivery.conclusaoStatus };
      }

      if (onlyDigits(delivery.motoboyCpf) !== driverCpf) {
        const error = new Error('Entrega nao pertence ao motoboy.');
        error.status = 409;
        error.code = 'entrega_nao_pertence_ao_motoboy';
        throw error;
      }
      if (delivery.status === 'cancelada') {
        const error = new Error('Entrega cancelada.');
        error.status = 409;
        error.code = 'entrega_cancelada';
        throw error;
      }
      const exclusiveService = delivery.tipo === 'servico_exclusivo';
      if (delivery.status !== 'retirada' && !((exclusiveService || planAuto) && delivery.status === 'aceita')) {
        const error = new Error('Confirme a retirada do pedido antes de finalizar a entrega.');
        error.status = 409;
        error.code = 'confirme_retirada_antes_de_finalizar';
        throw error;
      }
      if (delivery.saldoDebitadoEm) {
        const error = new Error('Entrega ja foi debitada.');
        error.status = 409;
        error.code = 'entrega_ja_debitada';
        throw error;
      }

      if (!exclusiveService && !approvalCompanyId && !planAuto) {
        const pickupMs = timestampMs(delivery.retiradaConfirmadaEm);
        if (!pickupMs || Date.now() - pickupMs < 30 * 1000) {
          const error = new Error('Aguarde alguns segundos apos confirmar a retirada antes de finalizar.');
          error.status = 409;
          error.code = 'finalizacao_rapida_demais';
          throw error;
        }
        const location = liveLocationFor(deliveryRef.path, delivery.motoboyLocalizacao) || {};
        const locationMs = Number(location.serverTimestampMs || timestampMs(delivery.localizacaoAtualizadaEm));
        if (!locationMs || Date.now() - locationMs > 10 * 60 * 1000) {
          const error = new Error('Atualize sua localizacao perto do destino antes de finalizar.');
          error.status = 409;
          error.code = 'localizacao_finalizacao_desatualizada';
          throw error;
        }
        if (delivery.entregaNaNota && body.confirmarLoteEntregue !== true) {
          const error = new Error('Confirme que todas as entregas do lote foram concluidas.');
          error.status = 409;
          error.code = 'confirme_lote_entregue';
          throw error;
        }
        if (!delivery.entregaNaNota) {
          const finalExtra = Array.isArray(delivery.pontosExtras) && delivery.pontosExtras.length
            ? delivery.pontosExtras[delivery.pontosExtras.length - 1]
            : null;
          const finalDestination = finalExtra
            ? { lat: finalExtra.lat, lon: finalExtra.lon }
            : { lat: delivery.entregaLat, lon: delivery.entregaLon };
          const distanceToDestination = coordinateDistanceKm(
            { lat: location.latitude, lon: location.longitude },
            finalDestination
          );
          const allowedDistanceKm = Math.max(2, Math.min(5, Number(location.accuracy || 0) / 1000 + 0.5));
          if (!Number.isFinite(distanceToDestination) || distanceToDestination > allowedDistanceKm) {
            const error = new Error('Chegue mais perto do endereco de entrega para finalizar.');
            error.status = 409;
            error.code = 'motoboy_longe_do_destino';
            throw error;
          }
        }
      }

      if (protectedDelivery(delivery) && !approvalCompanyId && !planAuto) {
        tx.update(deliveryRef, {
          conclusaoStatus: 'aguardando_empresa', conclusaoSolicitadaEm: admin.firestore.FieldValue.serverTimestamp(),
          conclusaoSolicitadaPorCpf: driverCpf, conclusaoLocalizacao: delivery.motoboyLocalizacao || null,
          rastreamentoAtivo: false, atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
        });
        tx.set(deliveryRef.collection('confirmacoes').doc('solicitacao_conclusao'), {
          acao: 'solicitar_conclusao', ator: driverCpf, criadoEm: admin.firestore.FieldValue.serverTimestamp()
        });
        return { status: 'retirada', pendingApproval: true, conclusaoStatus: 'aguardando_empresa' };
      }

      const valor = money(delivery.saldoReservado || delivery.valor || 0);
      const split = deliverySplit(delivery);
      const quantidadeExclusivo = delivery.tipo === 'servico_exclusivo'
        ? Math.max(0, Math.min(300, Math.floor(Number(body.quantidadeEntregasExclusivo || 0))))
        : 0;
      const companyRef = companyRefFromPhone(delivery.empresaId || delivery.telefoneEmpresa);
      if (!companyRef || valor <= 0) {
        const error = new Error('Dados de saldo da empresa invalidos.');
        error.status = 409;
        error.code = 'saldo_empresa_invalido';
        throw error;
      }

      const companySnap = await tx.get(companyRef);
      const balance = companyBalance(companySnap.exists ? companySnap.data() : {});
      if (balance.reservado < valor || (protectedDelivery(delivery) && balance.saldo < balance.reservado)) {
        const error = new Error('A reserva da empresa nao cobre esta entrega. Chame o suporte antes de finalizar.');
        error.status = 409;
        error.code = 'saldo_reservado_insuficiente';
        throw error;
      }
      const nextSaldo = money(balance.saldo - valor);
      const nextReserved = money(Math.max(0, balance.reservado - valor));
      const earningEvent = driverEarningEvent('entrega', deliveryRef.id, { ...delivery, valor, ganhoMotoboy: split.driverAmount, quantidadeEntregasExclusivo: quantidadeExclusivo });
      await recordDriverEarning(tx, driverCpf, earningEvent);

      tx.set(companyRef, {
        saldo: nextSaldo,
        reservado: nextReserved,
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });

      tx.set(ledgerRef(companyRef.id), {
        tipo: 'debito',
        origem: 'entrega_finalizada',
        entregaId: deliveryRef.id,
        valor,
        motoboy: delivery.motoboy || '',
        motoboyCpf: driverCpf,
        saldoAntes: balance.saldo,
        saldoDepois: nextSaldo,
        reservadoAntes: balance.reservado,
        reservadoDepois: nextReserved,
        criadoEm: admin.firestore.FieldValue.serverTimestamp()
      });

      tx.update(deliveryRef, {
        status: 'finalizada',
        ...(approvalCompanyId ? { conclusaoStatus: 'aprovada_empresa', conclusaoAprovadaPorEmpresa: approvalCompanyId, conclusaoAprovadaEm: admin.firestore.FieldValue.serverTimestamp() } : {}),
        ...(planAuto ? { finalizadaAutomaticamentePlano: true, autoFinalizarEmMs: admin.firestore.FieldValue.delete() } : {}),
        rastreamentoAtivo: false,
        motoboyLocalizacao: admin.firestore.FieldValue.delete(),
        localizacaoAtualizadaEm: admin.firestore.FieldValue.delete(),
        finalizadaEm: admin.firestore.FieldValue.serverTimestamp(),
        ganhoContabilizadoEm: admin.firestore.FieldValue.serverTimestamp(),
        saldoDebitadoEm: admin.firestore.FieldValue.serverTimestamp(),
        ganhoMotoboy: split.driverAmount,
        ganhoApp: split.appFee,
        percentualMotoboy: split.driverPercent,
        percentualApp: split.appPercent,
        valorMotoboy: split.driverAmount,
        valorApp: split.appFee,
        quantidadeEntregasExclusivo: quantidadeExclusivo || admin.firestore.FieldValue.delete(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      });
      if (approvalCompanyId) tx.set(deliveryRef.collection('confirmacoes').doc('aprovacao_empresa'), {
        acao: 'aprovar_conclusao', ator: approvalCompanyId, valor, criadoEm: admin.firestore.FieldValue.serverTimestamp()
      });
      return { status: 'finalizada' };
    });
}
app.post('/api/deliveries/:deliveryId/finish', async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.body.driverCpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    await getDriverWithProof(driverCpf, req.body);
    const deliveryRef = db.collection('entregas').doc(req.params.deliveryId);
    const result = await finishCompanyDelivery(deliveryRef, driverCpf, req.body);
    const finished = (await deliveryRef.get()).data() || {};
    emitDeliveryTracking(finished.empresaId || finished.telefoneEmpresa, {
      deliveryId: deliveryRef.id, status: result.status, conclusaoStatus: result.conclusaoStatus || finished.conclusaoStatus || '',
      confirmacaoEmpresaVersao: finished.confirmacaoEmpresaVersao || 0, rastreamentoAtivo: false
    });
    adminStateCache = null;
    res.json({ ok: true, ...result });
  } catch (error) { next(error); }
});

app.post('/api/drivers/:cpf/mercadopago/oauth-link', authLimiter, async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.params.cpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    // Trocar a conta que recebe o dinheiro: so com a chave do celular (nunca CNH + telefone).
    await getDriverWithProof(driverCpf, req.body, { requireSession: true });

    const state = crypto.randomBytes(32).toString('hex');
    await db.collection('mercadoPagoOAuthStates').doc(hashSecret(state)).set({
      driverCpf,
      expiresAtMs: Date.now() + MP_OAUTH_STATE_MS,
      criadaEm: admin.firestore.FieldValue.serverTimestamp()
    });
    const params = new URLSearchParams({
      client_id: requiredEnv('MP_CLIENT_ID'),
      response_type: 'code',
      platform_id: 'mp',
      state,
      redirect_uri: requiredEnv('MP_REDIRECT_URI')
    });
    return res.json({ ok: true, url: `https://auth.mercadopago.com.br/authorization?${params.toString()}` });
  } catch (error) {
    return next(error);
  }
});

app.post('/api/rides/:rideId/location', async (req, res, next) => {
  try {
    const validation = validateLocation(req.body);
    if (validation.error) return res.status(422).json({ error: validation.error, message: validation.error });
    const driverCpf = onlyDigits(req.body.driverCpf);
    const latitude = Number(req.body.latitude);
    const longitude = Number(req.body.longitude);
    const accuracy = Math.max(0, Number(req.body.accuracy || 0));
    const clientTimestamp = Number(req.body.timestamp || Date.now());
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      return res.status(400).json({ error: 'coordenadas_invalidas' });
    }
    if (!Number.isFinite(clientTimestamp) || Math.abs(Date.now() - clientTimestamp) > 5 * 60 * 1000) {
      return res.status(400).json({ error: 'localizacao_fora_do_tempo' });
    }
    await getDriverWithProof(driverCpf, req.body);

    const rideRef = db.collection('corridas').doc(req.params.rideId);
    const result = await saveTrackedLocation(rideRef, driverCpf, req.body, false);
    if (result.ignored) return res.json({ ok: true, ignored: result.ignored });
    if (!result.live) rideStatusCache.delete(req.params.rideId);
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

app.get('/api/mercadopago/oauth/start', (_req, res) => {
  const updatedPanel = `${appUrl('/motoboy.html')}?v=138&reconnect=mercadopago`;
  res.set('cache-control', 'no-store');
  return res.redirect(302, updatedPanel);
});

app.get('/api/mercadopago/oauth/callback', async (req, res, next) => {
  try {
    if (req.query.error) {
      const detail = escapeHtml(String(req.query.error_description || req.query.error || 'Autorizacao recusada pelo Mercado Pago.').slice(0, 400));
      return res.status(400).send(`
        <html><body style="font-family:Arial,sans-serif;background:#090911;color:#fff;padding:24px">
          <h1>Mercado Pago nao conectou</h1>
          <p>${detail}</p>
          <p>Confira se a aplicacao do Mercado Pago esta ativa em producao, com a URL de redirecionamento exatamente igual a configurada no Render.</p>
          <a style="color:#ff9a00" href="${appUrl('/motoboy.html')}">Voltar para o painel do motoboy</a>
        </body></html>
      `);
    }

    const code = String(req.query.code || '');
    const state = String(req.query.state || '').trim();
    if (!code || !/^[a-f0-9]{64}$/i.test(state)) {
      return res.status(400).send('Autorizacao invalida.');
    }
    const stateRef = db.collection('mercadoPagoOAuthStates').doc(hashSecret(state));
    let driverCpf = '';
    await db.runTransaction(async (tx) => {
      const stateSnap = await tx.get(stateRef);
      const stateData = stateSnap.exists ? stateSnap.data() || {} : {};
      driverCpf = onlyDigits(stateData.driverCpf);
      if (!stateSnap.exists || driverCpf.length !== 11 || Number(stateData.expiresAtMs || 0) < Date.now()) {
        const error = new Error('Autorizacao expirada ou ja utilizada.');
        error.status = 400;
        error.code = 'oauth_state_invalido';
        throw error;
      }
      tx.delete(stateRef);
    });

    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: requiredEnv('MP_CLIENT_ID'),
      client_secret: requiredEnv('MP_CLIENT_SECRET'),
      code,
      redirect_uri: requiredEnv('MP_REDIRECT_URI')
    });

    const response = await fetch(`${MP_API}/oauth/token`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded'
      },
      body: params
    });
    const token = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = token.message || token.error_description || token.error || 'Falha ao autorizar Mercado Pago';
      return res.status(response.status).send(`
        <html><body style="font-family:Arial,sans-serif;background:#090911;color:#fff;padding:24px">
          <h1>Mercado Pago nao conectou</h1>
          <p>${escapeHtml(String(detail).slice(0, 400))}</p>
          <p>Confira credenciais, Client Secret e Redirect URI da aplicacao Mercado Pago.</p>
          <a style="color:#ff9a00" href="${appUrl('/motoboy.html')}">Voltar para o painel do motoboy</a>
        </body></html>
      `);
    }

    await db.collection('motoboys').doc(driverCpf).set({
      mercadoPago: {
        userId: token.user_id || null,
        accessToken: token.access_token,
        refreshToken: token.refresh_token || null,
        publicKey: token.public_key || null,
        liveMode: !!token.live_mode,
        scope: token.scope || null,
        expiresIn: token.expires_in || null,
        conectadoEm: admin.firestore.FieldValue.serverTimestamp()
      },
      atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    // Aviso no WhatsApp do motoboy (e do dono, se OWNER_WHATSAPP estiver configurado).
    const conectado = await db.collection('motoboys').doc(driverCpf).get().then((snap) => snap.data() || {}).catch(() => ({}));
    const avisoMp = `💳 Nexus MotoJá: a conta Mercado Pago que recebe as corridas de ${cleanText(conectado.nome, 60) || 'motoboy'} foi conectada agora.
Se não foi você, avise o dono imediatamente.`;
    await driverSessionsApi.notify(conectado.telefone, avisoMp);
    if (process.env.OWNER_WHATSAPP) await driverSessionsApi.notify(process.env.OWNER_WHATSAPP, avisoMp);
    return res.redirect(appUrl('/motoboy.html?mp=ok'));
  } catch (error) {
    return next(error);
  }
});

app.post('/api/rides/:rideId/payment/preference', assertAdmin, async (req, res, next) => {
  try {
    const rideRef = db.collection('corridas').doc(req.params.rideId);
    const rideSnap = await rideRef.get();
    if (!rideSnap.exists) return res.status(404).json({ error: 'corrida_nao_encontrada' });

    const ride = rideSnap.data();
    const driverCpf = onlyDigits(req.body.driverCpf || ride.motoboyCpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'motoboy_sem_cpf' });

    const preference = await createPaymentPreference(rideSnap.id, ride, driverCpf);

    await rideRef.set({
      pagamento: {
        provider: 'mercadopago',
        preferenceId: preference.preferenceId,
        initPoint: preference.initPoint,
        sandboxInitPoint: preference.sandboxInitPoint,
        status: 'preference_created',
        total: preference.total,
        appFee: preference.appFee,
        driverAmount: preference.driverAmount,
        cobrancaDividaApp: preference.cobrancaDividaApp || 0,
        criadoEm: admin.firestore.FieldValue.serverTimestamp()
      },
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    res.json({
      ...preference
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/rides/:rideId/payment/point-order', createRideLimiter, async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.body.driverCpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    await getDriverWithProof(driverCpf, req.body);

    const rideRef = db.collection('corridas').doc(String(req.params.rideId || ''));
    const rideSnap = await rideRef.get();
    if (!rideSnap.exists) return res.status(404).json({ error: 'corrida_nao_encontrada' });
    const ride = rideSnap.data() || {};
    if (onlyDigits(ride.motoboyCpf) !== driverCpf) {
      return res.status(409).json({ error: 'corrida_nao_pertence_ao_motoboy' });
    }
    if (ride.status !== 'aceita') {
      return res.status(409).json({ error: 'corrida_nao_esta_em_andamento', message: 'A corrida precisa estar aceita para cobrar por aproximacao.' });
    }
    if (ride.pagamentoConfirmadoEm || ride.pagamento?.status === 'approved') {
      return res.status(409).json({ error: 'pagamento_ja_aprovado', message: 'Pagamento desta corrida ja consta como aprovado.' });
    }

    const pointOrder = await createPointPaymentOrder(rideSnap.id, ride, driverCpf);
    await rideRef.set({
      pagamento: {
        ...(ride.pagamento || {}),
        provider: 'mercadopago',
        point: {
          orderId: pointOrder.orderId,
          externalReference: pointOrder.externalReference,
          terminalId: pointOrder.terminalId,
          status: pointOrder.status,
          statusDetail: pointOrder.statusDetail,
          total: pointOrder.total,
          appFee: pointOrder.appFee,
          driverAmount: pointOrder.driverAmount,
          criadoEm: admin.firestore.FieldValue.serverTimestamp()
        },
        status: ride.pagamento?.status || 'point_order_created',
        total: ride.pagamento?.total || pointOrder.total,
        appFee: ride.pagamento?.appFee || pointOrder.appFee,
        driverAmount: ride.pagamento?.driverAmount || pointOrder.driverAmount
      },
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    res.status(201).json({
      ok: true,
      message: 'Cobranca enviada para o terminal Mercado Pago Point. Aproxime o cartao no celular/maquininha cadastrada.',
      ...pointOrder
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/rides/:rideId/payment/point-order/status', createRideLimiter, async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.body.driverCpf);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    await getDriverWithProof(driverCpf, req.body);

    const rideRef = db.collection('corridas').doc(String(req.params.rideId || ''));
    const rideSnap = await rideRef.get();
    if (!rideSnap.exists) return res.status(404).json({ error: 'corrida_nao_encontrada' });
    const ride = rideSnap.data() || {};
    if (onlyDigits(ride.motoboyCpf) !== driverCpf) {
      return res.status(409).json({ error: 'corrida_nao_pertence_ao_motoboy' });
    }
    const orderId = String(ride.pagamento?.point?.orderId || '');
    if (!orderId) return res.status(404).json({ error: 'point_order_nao_encontrada', message: 'Nenhuma cobranca por aproximacao foi criada para esta corrida.' });

    const order = await mpFetch(`/v1/orders/${encodeURIComponent(orderId)}`, {
      token: requiredEnv('MP_OWNER_ACCESS_TOKEN')
    });
    await rideRef.set({
      pagamento: {
        ...(ride.pagamento || {}),
        point: {
          ...(ride.pagamento?.point || {}),
          status: order.status || ride.pagamento?.point?.status || '',
          statusDetail: order.status_detail || ride.pagamento?.point?.statusDetail || '',
          atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
        }
      },
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    res.json({
      ok: true,
      orderId,
      status: order.status || '',
      statusDetail: order.status_detail || '',
      paymentStatus: order.transactions?.payments?.[0]?.status || ''
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/rides/:rideId/payment/presential-report', createRideLimiter, async (req, res, next) => {
  try {
    const driverCpf = onlyDigits(req.body.driverCpf);
    const codigo = cleanText(req.body.codigo || req.body.comprovante || '', 80);
    const observacao = cleanText(req.body.observacao || '', 180);
    if (driverCpf.length !== 11) return res.status(400).json({ error: 'driverCpf_invalido' });
    if (!codigo) {
      return res.status(400).json({
        error: 'codigo_pagamento_obrigatorio',
        message: 'Informe o codigo/autorizacao do comprovante para registrar pagamento por aproximacao.'
      });
    }
    await getDriverWithProof(driverCpf, req.body);

    const rideRef = db.collection('corridas').doc(String(req.params.rideId || ''));
    const rideSnap = await rideRef.get();
    if (!rideSnap.exists) return res.status(404).json({ error: 'corrida_nao_encontrada' });
    const ride = rideSnap.data() || {};
    if (onlyDigits(ride.motoboyCpf) !== driverCpf) {
      return res.status(409).json({ error: 'corrida_nao_pertence_ao_motoboy' });
    }
    if (ride.status !== 'aceita') {
      return res.status(409).json({ error: 'corrida_nao_esta_em_andamento', message: 'A corrida precisa estar aceita para registrar pagamento presencial.' });
    }
    if (!ride.clienteAvisadoEm) {
      return res.status(409).json({ error: 'avise_o_cliente_antes_de_registrar_pagamento', message: 'Avise o cliente antes de registrar pagamento presencial.' });
    }

    await rideRef.set({
      pagamento: {
        ...(ride.pagamento || {}),
        provider: ride.pagamento?.provider || 'mercadopago',
        status: 'presencial_em_conferencia',
        valido: false,
        presencialManual: {
          tipo: 'aproximacao_manual',
          codigo,
          observacao,
          valorInformado: money(ride.valor),
          motoboy: ride.motoboy || '',
          motoboyCpf: driverCpf,
          informadoEm: admin.firestore.FieldValue.serverTimestamp()
        }
      },
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    res.json({
      ok: true,
      message: 'Pagamento por aproximacao registrado para conferencia do dono. O link/Pix continua disponivel como alternativa.'
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/mercadopago/webhook', async (req, res, next) => {
  try {
    const paymentId = req.query.id || req.body?.data?.id;
    const topic = req.query.topic || req.query.type || req.body?.type;
    if (!paymentId || !String(topic).includes('payment')) {
      return res.status(200).json({ ignored: true });
    }
    if (!/^\d{1,40}$/.test(String(paymentId))) return res.status(400).json({ error: 'mercadopago_payment_id_invalido' });

    const webhookDriverCpf = onlyDigits(req.query.driverCpf);
    let payment;
    let paymentSource = 'owner';
    try {
      payment = await mpFetch(`/v1/payments/${paymentId}`, {
        token: requiredEnv('MP_OWNER_ACCESS_TOKEN')
      });
    } catch (ownerError) {
      if (webhookDriverCpf.length !== 11) throw ownerError;
      const driverSnap = await db.collection('motoboys').doc(webhookDriverCpf).get();
      const sellerToken = driverSnap.data()?.mercadoPago?.accessToken;
      if (!sellerToken) throw ownerError;
      payment = await mpFetch(`/v1/payments/${paymentId}`, { token: sellerToken });
      paymentSource = 'driver';
    }

    if (String(payment.id) !== String(paymentId)) {
      return res.status(409).json({ error: 'mercadopago_payment_id_divergente' });
    }
    const externalReference = String(payment.external_reference || '').trim();
    const metadataRideRef = String(payment.metadata?.ride_id || '').trim();
    const hintedRideRef = String(req.query.rideId || '').trim();
    const normalizedRideRef = (value) => String(value || '').replace(/^ride_/, '');
    if (externalReference && metadataRideRef
      && normalizedRideRef(externalReference) !== normalizedRideRef(metadataRideRef)) {
      return res.status(409).json({ error: 'mercadopago_referencia_divergente' });
    }
    const authoritativeReference = externalReference || metadataRideRef;
    if (hintedRideRef && authoritativeReference
      && normalizedRideRef(hintedRideRef) !== normalizedRideRef(authoritativeReference)) {
      return res.status(409).json({ error: 'mercadopago_webhook_alvo_divergente' });
    }

    const paymentKind = String(payment.metadata?.payment_kind || '');
    if (authoritativeReference.startsWith('deposit:') || paymentKind === 'company_deposit') {
      const depositId = String(payment.metadata?.deposit_id || authoritativeReference.replace(/^deposit:/, '')).trim();
      await applyCompanyDepositPayment(payment, depositId, paymentSource);
      return res.json({ ok: true, kind: 'company_deposit' });
    }

    if (authoritativeReference.startsWith('car:') || paymentKind === 'car_ride') {
      const carRideId = String(payment.metadata?.car_ride_id || authoritativeReference.replace(/^car:/, '')).trim();
      const expectedReference = `car:${carRideId}`;
      if (!carRideId || paymentKind !== 'car_ride' || externalReference !== expectedReference
        || metadataRideRef !== expectedReference || String(payment.currency_id || '').toUpperCase() !== 'BRL') {
        return res.status(409).json({ error: 'corrida_carro_mercadopago_nao_autentica' });
      }
      const rideRef = db.collection('corridasCarro').doc(carRideId);
      const usageRef = db.collection('mercadoPagoPagamentos').doc(hashSecret(String(payment.id)));
      await db.runTransaction(async (tx) => {
        const [rideSnap, usageSnap] = await Promise.all([tx.get(rideRef), tx.get(usageRef)]);
        if (!rideSnap.exists) {
          const error = new Error('Corrida de carro do pagamento nao encontrada.');
          error.status = 404;
          error.code = 'corrida_carro_pagamento_nao_encontrada';
          throw error;
        }
        const ride = rideSnap.data() || {};
        const target = `car_ride:${carRideId}`;
        if (usageSnap.exists && usageSnap.data()?.target !== target) {
          const error = new Error('Pagamento Mercado Pago ja vinculado a outra operacao.');
          error.status = 409;
          error.code = 'pagamento_mercadopago_reutilizado';
          throw error;
        }
        const rideDriverCpf = onlyDigits(ride.motoristaCpf);
        const metadataDriverCpf = onlyDigits(payment.metadata?.driver_cpf);
        if (!rideDriverCpf || metadataDriverCpf !== rideDriverCpf
          || (webhookDriverCpf && webhookDriverCpf !== rideDriverCpf)
          || (paymentSource === 'driver' && webhookDriverCpf !== rideDriverCpf)) {
          const error = new Error('Pagamento nao pertence ao motorista desta corrida.');
          error.status = 409;
          error.code = 'pagamento_motorista_carro_divergente';
          throw error;
        }
        const totalPago = money(payment.transaction_amount);
        const valorEsperado = money(ride.pagamento?.total || ride.valor || 0);
        const pagamentoAprovado = payment.status === 'approved';
        const valorConfere = valorEsperado > 0 && Math.abs(totalPago - valorEsperado) <= 0.01;
        tx.set(usageRef, {
          target, paymentId: String(payment.id), status: String(payment.status || ''),
          atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
        tx.update(rideRef, {
          pagamento: {
            ...(ride.pagamento || {}), provider: 'mercadopago', paymentId: String(payment.id),
            status: payment.status, statusDetail: payment.status_detail || null, totalPago, valorEsperado,
            valido: pagamentoAprovado && valorConfere,
            divergencia: pagamentoAprovado && !valorConfere
              ? `Valor pago ${totalPago.toFixed(2)} diferente do esperado ${valorEsperado.toFixed(2)}` : null,
            appFee: money(payment.marketplace_fee || payment.metadata?.app_fee || ride.pagamento?.appFee || 0),
            driverAmount: money(payment.metadata?.driver_amount || ride.pagamento?.driverAmount || 0),
            atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
          },
          pagamentoConfirmadoEm: pagamentoAprovado && valorConfere
            ? admin.firestore.FieldValue.serverTimestamp() : admin.firestore.FieldValue.delete(),
          atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
        });
      });
      return res.json({ ok: true, kind: 'car_ride' });
    }
    const rideId = normalizedRideRef(authoritativeReference);
    if (!rideId || rideId.startsWith('deposit:')) return res.status(200).json({ ignored: true });
    if (!authoritativeReference
      || (metadataRideRef && normalizedRideRef(metadataRideRef) !== rideId)
      || (externalReference && normalizedRideRef(externalReference) !== rideId)
      || String(payment.currency_id || '').toUpperCase() !== 'BRL') {
      return res.status(409).json({ error: 'corrida_mercadopago_nao_autentica' });
    }

    const rideRef = db.collection('corridas').doc(rideId);
    const usageRef = db.collection('mercadoPagoPagamentos').doc(hashSecret(String(payment.id)));
    const repasseRef = db.collection('repassesMotoboy').doc(rideId);
    let extratoPagamento = null;
    await db.runTransaction(async (tx) => {
      extratoPagamento = null;
      const [rideSnap, usageSnap, repasseSnap] = await Promise.all([tx.get(rideRef), tx.get(usageRef), tx.get(repasseRef)]);
      if (!rideSnap.exists) {
        const error = new Error('Corrida do pagamento nao encontrada.');
        error.status = 404;
        error.code = 'corrida_pagamento_nao_encontrada';
        throw error;
      }
      const ride = rideSnap.data() || {};
      const target = `ride:${rideId}`;
      if (usageSnap.exists && usageSnap.data()?.target !== target) {
        const error = new Error('Pagamento Mercado Pago ja vinculado a outra operacao.');
        error.status = 409;
        error.code = 'pagamento_mercadopago_reutilizado';
        throw error;
      }
      const rideDriverCpf = onlyDigits(ride.motoboyCpf);
      const metadataDriverCpf = onlyDigits(payment.metadata?.driver_cpf);
      if ((metadataDriverCpf && rideDriverCpf && metadataDriverCpf !== rideDriverCpf)
        || (webhookDriverCpf && rideDriverCpf && webhookDriverCpf !== rideDriverCpf)
        || (paymentSource === 'driver' && webhookDriverCpf && webhookDriverCpf !== rideDriverCpf)) {
        const error = new Error('Pagamento nao pertence ao motoboy desta corrida.');
        error.status = 409;
        error.code = 'pagamento_motoboy_divergente';
        throw error;
      }

      const totalPago = money(payment.transaction_amount);
      const valorEsperado = money(ride.pagamento?.total || ride.valor || 0);
      const pagamentoAprovado = payment.status === 'approved';
      const valorConfere = valorEsperado > 0 && Math.abs(totalPago - valorEsperado) <= 0.01;
      const anterior = ride.pagamento || {};
      // Ja finalizada como paga em dinheiro: pagamento pelo link depois disso fica para o dono estornar.
      if (ride.pagoEmDinheiro && pagamentoAprovado && anterior.paymentId !== String(payment.id)) {
        tx.set(rideRef, {
          pagamentoDuplicadoEm: admin.firestore.FieldValue.serverTimestamp(),
          pagamentosDuplicados: { [String(payment.id)]: { status: payment.status, total: totalPago, conta: paymentSource, depoisDeDinheiro: true } }
        }, { merge: true });
        return;
      }
      if (anterior.status === 'approved' && anterior.valido !== false && anterior.paymentId
        && anterior.paymentId !== String(payment.id)) {
        // Segundo pagamento da mesma corrida (link e cartao): nao apaga o primeiro;
        // fica marcado para o dono estornar.
        if (pagamentoAprovado) {
          tx.set(rideRef, {
            pagamentoDuplicadoEm: admin.firestore.FieldValue.serverTimestamp(),
            pagamentosDuplicados: { [String(payment.id)]: { status: payment.status, total: totalPago, conta: paymentSource } }
          }, { merge: true });
        }
        return;
      }
      const cartaoApp = paymentSource === 'owner' && payment.metadata?.payment_kind === 'ride_card_owner';
      const pagamento = {
        ...anterior,
        ...(cartaoApp ? { receiver: 'motoja_owner', metodo: 'cartao_app' } : {}),
        // Pix, cartao de credito/debito...: o dono ve na lista de corridas.
        ...mpPaymentForm(payment),
        provider: 'mercadopago',
        paymentId: String(payment.id),
        status: payment.status,
        statusDetail: payment.status_detail || null,
        totalPago,
        valorEsperado,
        valido: pagamentoAprovado && valorConfere,
        divergencia: pagamentoAprovado && !valorConfere
          ? `Valor pago ${totalPago.toFixed(2)} diferente do esperado ${valorEsperado.toFixed(2)}`
          : null,
        appFee: money(payment.metadata?.app_fee || ride.pagamento?.appFee || payment.marketplace_fee || 0),
        driverAmount: money(payment.metadata?.driver_amount || ride.pagamento?.driverAmount || 0),
        atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
      };
      // Desconto da taxa de corrida em dinheiro: so quando o pagamento aprovado trouxe a cobranca
      // na taxa do app (conta do motoboy). Pagamento na conta MotoJa desconta no repasse.
      const cobrancaPedida = money(payment.metadata?.cobranca_divida ?? anterior.cobrancaDividaApp ?? 0);
      if (pagamentoAprovado && valorConfere && !anterior.dividaDescontadaEm && cobrancaPedida > 0 && rideDriverCpf.length === 11
        && !payment.metadata?.payment_kind && (mpCollectedFee(payment) === null || mpCollectedFee(payment) + 0.01 >= money(pagamento.appFee + cobrancaPedida))) {
        pagamento.cobrancaDividaApp = cobrancaPedida;
        pagamento.dividaDescontadaEm = admin.firestore.FieldValue.serverTimestamp();
        recordDriverDebt(tx, rideDriverCpf, { centavos: -Math.round(cobrancaPedida * 100), tipo: 'desconto', refId: rideId, descricao: `Descontado da corrida de ${ride.nome || 'cliente'}` });
      } else if (anterior.dividaDescontadaEm) {
        pagamento.cobrancaDividaApp = anterior.cobrancaDividaApp || 0;
      } else {
        pagamento.cobrancaDividaApp = 0;
      }
      tx.set(usageRef, {
        target,
        paymentId: String(payment.id),
        status: String(payment.status || ''),
        atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      tx.update(rideRef, {
        pagamento,
        pagamentoConfirmadoEm: pagamentoAprovado && valorConfere
          ? admin.firestore.FieldValue.serverTimestamp()
          : admin.firestore.FieldValue.delete(),
        atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
      });
      if (pagamentoAprovado && valorConfere && ride.status === 'finalizada') extratoPagamento = { cpf: rideDriverCpf, ride: { ...ride, pagamento } };
      // Pago na conta da MotoJa: a parte do motoboy vira repasse a pagar.
      if (paymentSource === 'owner' && pagamento.receiver === 'motoja_owner') {
        const repasse = repasseUpdate(repasseSnap.exists ? repasseSnap.data() : null, {
          rideId, ride: { ...ride, pagamento }, payment, valido: pagamentoAprovado && valorConfere, driverAmount: pagamento.driverAmount
        });
        if (repasse) tx.set(repasseRef, repasse, { merge: true });
      }
    });
    if (extratoPagamento) await markEarningPayment(rideId, extratoPagamento.cpf, extratoPagamento.ride);

    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

async function supportEvolution(path, method = 'GET', body) {
  const base = String(process.env.EVOLUTION_API_URL || '').replace(/\/$/, '');
  const key = String(process.env.EVOLUTION_API_KEY || '').trim();
  if (!base || !key || !process.env.EVOLUTION_INSTANCE) throw new Error('whatsapp_nao_configurado');
  const response = await fetch(`${base}${path}`, {
    method, headers: { apikey: key, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`whatsapp_integracao_${response.status}`);
  return data;
}

const supportInstance = String(process.env.EVOLUTION_INSTANCE || '').trim();
const supportInstancePath = encodeURIComponent(supportInstance);
// Grupos de motoboys no WhatsApp por cidade. Conchal e o grupo configurado no painel;
// Aguai, Engenheiro Coelho e Araras sao achados pelo convite (o numero do bot precisa estar neles).
const WHATSAPP_CITY_GROUP_INVITES = {
  aguai: String(process.env.WHATSAPP_INVITE_AGUAI || 'J158HwE8CqTBxl2sED0p9h').trim(),
  engenheiro_coelho: String(process.env.WHATSAPP_INVITE_ENGENHEIRO_COELHO || 'CSWASGndxeDGNzulpsks2Y').trim(),
  araras: String(process.env.WHATSAPP_INVITE_ARARAS || 'CMtx4ftpfuHGYE1JuME2oX').trim()
};
const whatsappCityGroups = new Map();
async function whatsappGroupFor(city, settings = {}) {
  if (city === 'conchal') return settings.driverGroupJid || '';
  const invite = WHATSAPP_CITY_GROUP_INVITES[city];
  if (!invite) return '';
  const cached = whatsappCityGroups.get(city);
  if (cached && cached.until > Date.now()) return cached.jid;
  let jid = '';
  try {
    const info = await supportEvolution(`/group/inviteInfo/${supportInstancePath}?inviteCode=${encodeURIComponent(invite)}`);
    const id = String(info?.id || info?.groupJid || info?.jid || '');
    jid = /^\d+(-\d+)?@g\.us$/.test(id) ? id : '';
  } catch (error) {
    console.error('whatsapp city group lookup failed', city, String(error?.message || '').slice(0, 120));
  }
  whatsappCityGroups.set(city, { jid, until: Date.now() + (jid ? 6 * 3600000 : 10 * 60000) });
  return jid;
}

// ---------- Quem esta nos grupos de motoboys do WhatsApp ----------
// O numero da empresa precisa estar nos grupos. Compara DDD + 8 ultimos numeros, porque o
// WhatsApp guarda muitos celulares do Brasil sem o 9 da frente. Participante que aparece
// so com id interno (LID, sem numero) nao da para conferir: o painel mostra quantos sao.
const DRIVER_GROUP_CITIES = SERVED_CITIES;
const groupParticipantsCache = new Map();

function groupPhoneKey(value) {
  const d = onlyDigits(value).replace(/^55(?=\d{10,11}$)/, '');
  return d.length === 10 || d.length === 11 ? `${d.slice(0, 2)}${d.slice(-8)}` : '';
}

function participantPhoneKey(participant = {}) {
  const fields = typeof participant === 'string'
    ? [participant]
    : [participant.phoneNumber, participant.pn, participant.jid, participant.id];
  for (const field of fields) {
    const text = String(field || '');
    if (!text || text.endsWith('@lid') || text.endsWith('@g.us')) continue;
    const key = groupPhoneKey(text.split('@')[0]);
    if (key) return key;
  }
  return '';
}

async function groupPhoneKeys(jid) {
  const cached = groupParticipantsCache.get(jid);
  if (cached && cached.until > Date.now()) return cached.value;
  const data = await supportEvolution(`/group/participants/${supportInstancePath}?groupJid=${encodeURIComponent(jid)}`);
  const list = Array.isArray(data) ? data : Array.isArray(data?.participants) ? data.participants : [];
  const keys = new Set();
  let semNumero = 0;
  for (const participant of list) {
    const key = participantPhoneKey(participant);
    if (key) keys.add(key);
    else semNumero += 1;
  }
  const value = { keys, total: list.length, semNumero };
  groupParticipantsCache.set(jid, { value, until: Date.now() + 10 * 60000 });
  return value;
}

app.get('/api/admin/drivers/groups', assertOwner, async (_req, res, next) => {
  try {
    res.set('cache-control', 'no-store');
    const settings = await supportAutomation.config();
    const grupos = {};
    const membros = {};
    for (const city of DRIVER_GROUP_CITIES) {
      const jid = await whatsappGroupFor(city, settings).catch(() => '');
      if (!jid) { grupos[city] = { configurado: false }; continue; }
      try {
        const info = await groupPhoneKeys(jid);
        membros[city] = info.keys;
        grupos[city] = { configurado: true, total: info.total, semNumero: info.semNumero };
      } catch (error) {
        grupos[city] = { configurado: true, erro: true };
      }
    }
    // Economia do banco: usa a lista de motoboys que o painel ja carregou (antes relia todos os
    // motoboys a cada 5 min enquanto o painel ficava aberto: ~100 leituras por vez).
    const carregados = adminCollectionCache.get('motoboys');
    const lista = carregados?.docs?.size
      ? [...carregados.docs.values()]
      : await adminCollection('motoboys', { limit: 500, updatedField: 'atualizadoEm', fullReloadMs: 30 * 60 * 1000 });
    const motoboys = {};
    lista.forEach((driver) => {
      const key = groupPhoneKey(driver?.telefone);
      motoboys[driver.id] = Object.fromEntries(DRIVER_GROUP_CITIES.map((city) => [city, membros[city] ? !!key && membros[city].has(key) : null]));
    });
    return res.json({ ok: true, grupos, motoboys });
  } catch (error) {
    return next(error);
  }
});

const geminiSupport = createGeminiSupport({ reserveBudget: () => reserveGeminiQuota(db) });
const learnedAddresses = createLearnedAddresses({ db });
const receiptReader = createGeminiReceiptReader({ reserveBudget: () => reserveSupportAiQuota(db, 'gemini-nota') });
const openrouterSupport = createOpenRouterSupport({ reserveBudget: () => reserveSupportAiQuota(db, 'openrouter') });
// ---------- Pedido de corrida pelo WhatsApp da empresa ----------
// A conversa fica em whatsapp-booking.js; aqui ficam os acessos ao mapa e as regras da corrida,
// as mesmas do app. Distancia acima disso fica com o atendimento.
const BOOKING_MAX_KM = 60;

async function reverseGeocodeText(point) {
  if (!GEOAPIFY_API_KEY) return '';
  const params = new URLSearchParams({ lat: String(point.lat), lon: String(point.lon), lang: 'pt', apiKey: GEOAPIFY_API_KEY });
  const response = await fetch(`https://api.geoapify.com/v1/geocode/reverse?${params.toString()}`, { signal: AbortSignal.timeout(10000) });
  const data = await response.json().catch(() => ({}));
  return response.ok ? cleanText(data.features?.[0]?.properties?.formatted || '', 200) : '';
}

// "Rua X 140 Limeira": sem virgula, a cidade depois do numero nao e reconhecida pelas
// conferencias do mapa; vira "Rua X 140, Limeira".
function bookingAddressText(typed) {
  if (requestedPlaceHint(typed)) return typed;
  const parts = typed.match(/^(.*\b\d{1,5}[a-z]?)\s+([^\d,]+)$/i);
  return parts && requestedPlaceHint(parts[2]) ? `${parts[1]}, ${parts[2].trim()}` : typed;
}

// Saida ou destino do pedido. Sem cidade escrita: na saida, a cidade e a unica onde o cadastro
// de ruas acha esse endereco (se forem varias ou nenhuma, pergunta); no destino, a da saida.
async function resolveBookingPlace({ text = '', location = null, city = '', role = 'destino' } = {}) {
  if (location) {
    const point = { lat: Number(location.lat), lon: Number(location.lon) };
    if (!validCoordinate(point)) return { ok: false };
    const served = cityForPoint(point);
    if (role === 'origem' && !served) return { ok: false, motivo: 'fora_da_area' };
    const near = await reverseGeocodeText(point).catch(() => '');
    return { ok: true, lugar: { gps: true, lat: point.lat, lon: point.lon, texto: 'Localização enviada pelo WhatsApp', encontrado: near || 'Localização enviada pelo WhatsApp', cidade: served } };
  }
  const typed = bookingAddressText(cleanText(text, 200));
  if (typed.length < 4) return { ok: false };
  const hint = requestedPlaceHint(typed);
  let cityKey = hint ? (gazetteerCityKey(hint) || '') : city;
  if (!hint && !cityKey) {
    const found = BOOKING_CITIES.filter((item) => gazetteerFor(item.key)?.search(typed).features.length).map((item) => item.key);
    if (found.length !== 1) return { ok: false, pedirCidade: true };
    cityKey = found[0];
  }
  const cityLabel = GAZETTEER_CITIES[cityKey]?.name || '';
  const query = hint || !cityLabel ? typed : `${typed}, ${cityLabel}`;
  let point = null;
  const learned = await learnedAddresses.lookup(typed, cityKey || hint.replace(/\s+/g, '_')).catch(() => null);
  if (learned) point = { lat: learned.lat, lon: learned.lon, text: `${learned.texto} - ${cityLabel || 'Conchal'} - SP` };
  if (!point) {
    try {
      point = await geocodeCapturedAddress(query);
    } catch {
      const data = GEOAPIFY_API_KEY
        ? await searchMapAddress({ text: query, original: typed, apiKey: GEOAPIFY_API_KEY, city: cityLabel || hint || 'Conchal' }).catch(() => null)
        : null;
      return { ok: false, sugestoes: Array.isArray(data?.suggestions) ? data.suggestions.slice(0, 3) : [] };
    }
  }
  const served = cityForPoint(point);
  if (role === 'origem' && !served) return { ok: false, motivo: 'fora_da_area' };
  return { ok: true, lugar: { gps: false, lat: point.lat, lon: point.lon, texto: typed, encontrado: cleanText(point.text, 200), cidade: served || cityKey || '' } };
}

function bookingPriceLabel(kmValue) {
  const period = rideFarePeriod();
  const mode = period === 'dia' ? '' : ` - modo ${period}`;
  if (kmValue <= 3) return `Até 3 km${mode}`;
  if (kmValue <= 5) return `Até 5 km${mode}`;
  if (kmValue <= 8) return `Até 8 km${mode}`;
  return `Acima de 8 km${mode}`;
}

async function quoteBookingRide(origem, destino) {
  const fail = (publicMessage) => Object.assign(new Error(publicMessage), { publicMessage });
  let kmValue;
  try {
    kmValue = await calculateRouteDistanceKm([{ lat: origem.lat, lon: origem.lon }, { lat: destino.lat, lon: destino.lon }]);
  } catch {
    throw fail('Não consegui calcular a rota até esse destino agora.');
  }
  if (!(kmValue > 0)) throw fail('A saída e o destino ficaram no mesmo lugar. Confira o destino.');
  if (kmValue > BOOKING_MAX_KM) throw fail(`Essa viagem passa de ${BOOKING_MAX_KM} km. Para viagens longas, escreva ATENDENTE que a equipe combina com você.`);
  try {
    ensureDistantRouteIsPlausible(kmValue, { origem: `${origem.encontrado} ${origem.cidade || ''}` }, destino.texto, destino.encontrado);
  } catch {
    throw fail('A rota até esse destino ficou estranha. Escreva o destino com rua, número, bairro e cidade.');
  }
  const cidade = inferNewRideOperatingCity({ origem: origem.encontrado, origemLat: origem.lat, origemLon: origem.lon }, origem.cidade);
  return { km: kmValue, valor: expectedFare(kmValue), periodo: rideFarePeriod(), cidade };
}

async function bookingCustomer(phone) {
  const national = onlyDigits(phone).replace(/^55(?=\d{10,11}$)/, '');
  const snap = await db.collection('clientes').doc(national).get();
  const customer = snap.data() || {};
  return snap.exists && customerProfileComplete(customer) ? { id: snap.id, nome: cleanText(customer.nome, 80), fotoCliente: validDriverPhoto(customer.fotoCliente) || '' } : null;
}

async function createBookingRide({ phone, nome, origem, destino, cotacao, requestId }) {
  const national = onlyDigits(phone).replace(/^55(?=\d{10,11}$)/, '');
  const customer = await bookingCustomer(phone).catch(() => null);
  const mapa = `https://www.google.com/maps?q=${origem.lat},${origem.lon}`;
  const ride = ridePublicData({
    clientRequestId: requestId,
    nome: customer?.nome || nome,
    telefoneCliente: national,
    origem: origem.gps ? `Localização enviada pelo WhatsApp (GPS)\nEndereço aproximado: ${origem.encontrado}\nMapa: ${mapa}` : origem.texto,
    origemDigitada: origem.gps ? 'Localização atual pelo GPS (WhatsApp)' : origem.texto,
    origemEncontrada: origem.encontrado,
    origemLat: origem.lat,
    origemLon: origem.lon,
    destino: destino.gps ? `Localização enviada pelo WhatsApp (GPS): ${destino.encontrado}` : destino.texto,
    destinoEncontrado: destino.encontrado,
    destinoLat: destino.lat,
    destinoLon: destino.lon,
    km: cotacao.km,
    valor: cotacao.valor,
    precoLabel: bookingPriceLabel(cotacao.km),
    origemMapa: origem.gps ? mapa : '',
    cidadeOperacao: cotacao.cidade
  });
  ride.cidadeOperacao = inferNewRideOperatingCity(ride, cotacao.cidade);
  ride.origemPedido = 'whatsapp';
  ride.whatsappAcompanhar = true;
  if (origem.gps) ride.origemEnderecoGps = origem.encontrado;
  if (customer) {
    ride.customerId = customer.id;
    ride.fotoCliente = customer.fotoCliente;
    ride.clienteVerificado = true;
  }
  if (!ride.nome || ride.telefoneCliente.length < 10) throw Object.assign(new Error('Pedido sem nome ou telefone.'), { status: 400 });
  return createRideRecord(ride);
}

async function findOpenBookingRide(phone) {
  const national = onlyDigits(phone).replace(/^55(?=\d{10,11}$)/, '');
  const snap = await activeJobsSnapshot('corridas', (job) => job.telefoneCliente === national && ['pendente', 'aceita'].includes(job.status),
    () => db.collection('corridas').where('telefoneCliente', '==', national).where('status', 'in', ['pendente', 'aceita']).limit(10).get());
  const day = Date.now() - 86400000;
  return snap.docs
    .map((doc) => ({ ...doc.data(), id: doc.id }))
    .filter((ride) => ['pendente', 'aceita'].includes(ride.status) && Math.max(timestampMs(ride.criadaEm), timestampMs(ride.aceitaEm)) > day)
    .sort((a, b) => timestampMs(b.criadaEm) - timestampMs(a.criadaEm))[0] || null;
}

// Mesmas regras do "Cancelar pedido" do app: so o telefone que pediu e so antes do aceite.
async function cancelBookingRide(phone, rideId) {
  const national = onlyDigits(phone).replace(/^55(?=\d{10,11}$)/, '');
  const ref = db.collection('corridas').doc(String(rideId || ''));
  let result = { status: 'encerrada', motoboy: '' };
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const ride = snap.data() || {};
    if (!snap.exists || onlyDigits(ride.telefoneCliente) !== national) { result = { status: 'encerrada', motoboy: '' }; return; }
    if (!['pendente', 'expirada'].includes(ride.status)) {
      result = { status: ride.status === 'aceita' ? 'aceita' : 'encerrada', motoboy: ride.motoboy || '' };
      return;
    }
    tx.update(ref, {
      status: 'cancelada',
      canceladoPor: 'Cliente',
      motivoCancelamento: 'Cliente cancelou pelo WhatsApp',
      canceladoEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp()
    });
    result = { status: 'cancelada', motoboy: '' };
  });
  rideStatusCache.delete(ref.id);
  return result;
}

// Mesmas regras do "Pedir novamente" do app.
async function renewBookingRide(phone, rideId) {
  const national = onlyDigits(phone).replace(/^55(?=\d{10,11}$)/, '');
  const ref = db.collection('corridas').doc(String(rideId || ''));
  let renewed = null;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const ride = snap.data() || {};
    if (!snap.exists || onlyDigits(ride.telefoneCliente) !== national || !['pendente', 'expirada'].includes(ride.status)) return;
    renewed = { ...ride, status: 'pendente' };
    tx.update(ref, {
      status: 'pendente',
      renovacoes: Number(ride.renovacoes || 0) + 1,
      expiradaEm: null,
      renovadaEm: admin.firestore.FieldValue.serverTimestamp(),
      criadaEm: admin.firestore.FieldValue.serverTimestamp(),
      atualizadaEm: admin.firestore.FieldValue.serverTimestamp(),
      whatsappAcompanhar: true,
      whatsappAvisoExpiradaEm: admin.firestore.FieldValue.delete()
    });
  });
  if (!renewed) return 'nao_renovada';
  rideStatusCache.delete(ref.id);
  notifyTelegramAboutRide(ref.id, renewed).catch((error) => console.error('telegram renew notify failed', error));
  return 'renovada';
}

// Cadastro obrigatorio depois das corridas gratis (mesma regra do app), contando pelo numero.
async function bookingRegistrationBlock(phone) {
  if (!CUSTOMER_REGISTRATION_ENFORCED) return '';
  if (await bookingCustomer(phone).catch(() => null)) return '';
  const national = onlyDigits(phone).replace(/^55(?=\d{10,11}$)/, '');
  const done = await db.collection('corridas').where('telefoneCliente', '==', national).where('status', '==', 'finalizada').limit(CUSTOMER_FREE_RIDES).get();
  if (done.size < CUSTOMER_FREE_RIDES) return '';
  return `Você já fez ${CUSTOMER_FREE_RIDES} corridas com a gente! 🎉 Para continuar pedindo, faça seu cadastro rapidinho no app: https://nexusmotoja.com.br/ (use este mesmo número de WhatsApp).`;
}

const whatsappBooking = createWhatsappBooking({
  db, encrypt: encryptSecret, decrypt: decryptSecret, rideExpireMs: RIDE_EXPIRE_MS,
  lookupCustomer: bookingCustomer,
  resolvePlace: resolveBookingPlace,
  quote: quoteBookingRide,
  createRide: createBookingRide,
  findOpenRide: findOpenBookingRide,
  cancelRide: cancelBookingRide,
  renewRide: renewBookingRide,
  registrationBlock: bookingRegistrationBlock
});

const supportAutomation = createSupportAutomation({
  db, instance: supportInstance, encrypt: encryptSecret, decrypt: decryptSecret,
  booking: whatsappBooking,
  generateReply: createSupportAiChain({ gemini: geminiSupport, openRouter: openrouterSupport, decrypt: decryptSecretSafe }),
  isSystemOutgoing: event => (automaticWhatsappMessages.get(hashSecret(`${event.phone}:${event.text}`)) || 0) > Date.now(),
  rideExpireMs: RIDE_EXPIRE_MS, deliveryExpireMs: DELIVERY_EXPIRE_MS,
  driverGain: (job, kind) => driverGainText(kind, job),
  // Mesma lista aberta dos motoboys (espelho ao vivo), em vez de consultar o banco a cada minuto.
  pendingJobs: (kind) => openJobsSnapshot(kind),
  // Fora do espelho = nao esta mais aberta (aceita some da lista de pendentes, mas continua no espelho).
  loadJob: async (kind, id) => (liveJobs.ready(kind) ? liveJobs.doc(kind, id) || { id, exists: false, data: () => ({}) } : null),
  async sendText(number, text) {
    const data = await supportEvolution(`/message/sendText/${supportInstancePath}`, 'POST', { number, text });
    return { sent: true, id: data.key?.id || data.messageId || '' };
  },
  // Best effort: the customer sees the message read and "digitando..." before the answer.
  async markRead(event) {
    await supportEvolution(`/chat/markMessageAsRead/${supportInstancePath}`, 'POST', { readMessages: [{ remoteJid: event.jid, fromMe: false, id: event.id }] });
  },
  async typing(number) {
    await supportEvolution(`/chat/sendPresence/${supportInstancePath}`, 'POST', { number, delay: 1200, presence: 'composing' });
  },
  // Reforcos e lembretes vao so para o grupo da cidade da corrida ou da entrega.
  groupFor: (job, kind, settings) => whatsappGroupFor(kind === 'entregas' ? deliveryOperatingCity(job) : rideOperatingCity(job), settings),
  async sendTelegram(job, text, kind) {
    const chat = telegramGroupChat(kind === 'entregas' ? deliveryOperatingCity(job) : rideOperatingCity(job));
    if (!chat || !process.env.TELEGRAM_BOT_TOKEN) return { sent: false };
    const response = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }), signal: AbortSignal.timeout(10000)
    });
    return { sent: response.ok };
  }
});

app.post('/api/support/whatsapp/webhook', async (req, res) => {
  bookingDirty = true;
  try {
    const settings = await supportAutomation.config();
    const secret = settings.webhookSecret ? decryptSecret(settings.webhookSecret) : '';
    if (!secret || !safeEqual(req.header('x-motoja-webhook-secret'), secret)) return res.status(401).json({ error: 'webhook_nao_autorizado' });
    const body = await enrichSupportMessage(req.body, supportInstance, id => supportEvolution(`/chat/findMessages/${supportInstancePath}`, 'POST', { where: { key: { id } }, limit: 10 }));
    return res.json({ ok: true, ...await supportAutomation.handle(body) });
  } catch {
    // Provider payloads and keys must never be logged or returned.
    console.error('support automation webhook failed');
    return res.status(503).json({ error: 'atendimento_temporariamente_indisponivel' });
  }
});

// Estado da conexao do WhatsApp do suporte na Evolution (open = conectado).
async function supportWhatsappConnection() {
  try {
    const data = await supportEvolution(`/instance/connectionState/${supportInstancePath}`);
    const state = String(data?.instance?.state || data?.state || '').toLowerCase();
    return { state: state || 'desconhecido', connected: state === 'open' };
  } catch (error) {
    return { state: 'indisponivel', connected: false, error: String(error?.message || '').slice(0, 120) };
  }
}

app.get('/api/admin/support-automation', authLimiter, assertOwner, async (_req, res, next) => {
  try {
    const settings = await supportAutomation.config(true);
    const tickets = await db.collection('supportAutomationTickets').where('status', '==', 'aguardando').get();
    const whatsapp = await supportWhatsappConnection();
    res.json({ enabled: !!settings.enabled, groupAlerts: !!settings.groupAlerts, groupName: settings.driverGroupName || '', groupConfigured: !!settings.driverGroupJid, phone: SUPPORT_PHONE,
      whatsapp, lastGroupNotice: supportAutomation.groupNoticeStatus(),
      gemini: { enabled: !!settings.geminiEnabled, configured: !!settings.geminiKeyEncrypted, model: settings.geminiModel || GEMINI_DEFAULT_MODEL, ...geminiSupport.status(), dailyLimit: 100, minuteLimit: 4 },
      openrouter: { enabled: !!settings.openrouterEnabled, configured: !!settings.openrouterKeyEncrypted, model: OPENROUTER_FREE_MODEL, ...openrouterSupport.status(), dailyLimit: 50, minuteLimit: 4 },
      tickets: tickets.docs.map(doc => ({ id: doc.id, telefone: decryptSecretSafe(doc.data().telefoneCriptografado), mensagem: decryptSecretSafe(doc.data().ultimaMensagemCriptografada), rideId: doc.data().rideId, requestedAt: doc.data().requestedAt })) });
  } catch (error) { next(error); }
});

app.post('/api/admin/support-automation/gemini', authLimiter, assertOwner, async (req, res) => {
  try {
    if (req.body?.enabled === false) {
      await supportAutomation.saveConfig({ geminiEnabled: false });
      return res.json({ ok: true, enabled: false });
    }
    const model = req.body?.model || GEMINI_DEFAULT_MODEL;
    if (!GEMINI_MODELS.includes(model)) return res.status(400).json({ error: 'modelo_gemini_invalido' });
    if (req.body?.freeTierConfirmed !== true) return res.status(400).json({ error: 'confirme_projeto_gratuito', message: 'Use uma chave de projeto Free Tier, sem faturamento vinculado. A assinatura do aplicativo Gemini não cobre esta API.' });
    const current = await supportAutomation.config(true);
    const apiKey = String(req.body?.apiKey || decryptSecretSafe(current.geminiKeyEncrypted) || '').trim();
    if (!/^[A-Za-z0-9_-]{20,200}$/.test(apiKey)) return res.status(400).json({ error: 'chave_gemini_invalida', message: 'Cole a chave do Google AI Studio neste painel. Não envie no chat.' });
    geminiSupport.reset();
    const probe = await geminiSupport.generate({ apiKey, model, text: 'Como faço para pedir uma corrida pelo aplicativo?' });
    if (!probe.answer) return res.status(503).json({ error: 'gemini_nao_confirmado', message: probe.reason === 'quota' || probe.reason === 'local_limit' ? 'Limite de uso atingido. O atendimento atual continua funcionando; tente ativar a IA depois.' : 'Não consegui confirmar o Gemini. Confira a chave e a disponibilidade do modelo no AI Studio. O atendimento atual continua funcionando.' });
    await supportAutomation.saveConfig({ geminiKeyEncrypted: encryptSecret(apiKey), geminiEnabled: true, geminiFreeTierConfirmed: true, geminiModel: model, geminiActivatedAt: Date.now() });
    return res.json({ ok: true, enabled: true, model });
  } catch {
    return res.status(503).json({ error: 'gemini_indisponivel', message: 'A IA está indisponível. O atendimento atual continua funcionando.' });
  }
});

app.post('/api/admin/support-automation/openrouter', authLimiter, assertOwner, async (req, res) => {
  try {
    if (req.body?.enabled === false) {
      await supportAutomation.saveConfig({ openrouterEnabled: false });
      return res.json({ ok: true, enabled: false });
    }
    const current = await supportAutomation.config(true);
    const apiKey = String(req.body?.apiKey || decryptSecretSafe(current.openrouterKeyEncrypted) || '').trim();
    if (!/^[A-Za-z0-9_-]{20,200}$/.test(apiKey)) return res.status(400).json({ error: 'chave_openrouter_invalida', message: 'Cole a chave da OpenRouter neste painel. Não envie no chat.' });
    openrouterSupport.reset();
    const probe = await openrouterSupport.generate({ apiKey, text: 'Como faço para pedir uma corrida pelo aplicativo?' });
    if (!probe.answer) return res.status(503).json({ error: 'openrouter_nao_confirmada', message: 'Não consegui confirmar um modelo gratuito disponível. Confira a chave ou tente depois. O atendimento atual continua funcionando.' });
    await supportAutomation.saveConfig({ openrouterKeyEncrypted: encryptSecret(apiKey), openrouterEnabled: true, openrouterActivatedAt: Date.now() });
    return res.json({ ok: true, enabled: true, model: OPENROUTER_FREE_MODEL });
  } catch {
    return res.status(503).json({ error: 'openrouter_indisponivel', message: 'A IA reserva está indisponível. O atendimento atual continua funcionando.' });
  }
});

app.post('/api/admin/support-automation/tickets/:ticketId/resolve', authLimiter, assertOwner, async (req, res, next) => {
  try {
    if (!/^[a-f0-9]{64}$/.test(req.params.ticketId)) return res.status(400).json({ error: 'ticket_invalido' });
    await db.collection('supportAutomationTickets').doc(req.params.ticketId).set({ status: 'resolvido', resolvedAt: Date.now(), expiresAt: new Date(Date.now() + 7 * 86400000) }, { merge: true });
    res.json({ ok: true });
  } catch (error) { next(error); }
});

app.post('/api/admin/support-automation/setup', authLimiter, assertOwner, async (_req, res) => {
  try {
    const list = await supportEvolution(`/instance/fetchInstances?instanceName=${supportInstancePath}`);
    const selected = (Array.isArray(list) ? list : []).find(item => (item.name || item.instance?.instanceName) === supportInstance);
    const connectedPhone = brazilPhone(String(selected?.ownerJid || selected?.instance?.owner || '').split('@')[0]);
    if (!selected || connectedPhone !== SUPPORT_PHONE || (selected.connectionStatus || selected.instance?.status) !== 'open') return res.status(409).json({ error: 'conecte_whatsapp_suporte', phone: SUPPORT_PHONE });
    const previous = await supportEvolution(`/webhook/find/${supportInstancePath}`);
    const webhook = previous?.webhook || previous || {};
    const url = `${BACKEND_BASE_URL}/api/support/whatsapp/webhook`;
    if (webhook.enabled && webhook.url !== url) return res.status(409).json({ error: 'webhook_existente_preservado' });
    const groups = await supportEvolution(`/group/fetchAllGroups/${supportInstancePath}?getParticipants=false`);
    const group = chooseDriverGroup(groups);
    if (!group) return res.status(409).json({ error: 'grupo_motoristas_nao_identificado' });
    const existing = await supportAutomation.config(true);
    const secret = existing.webhookSecret ? decryptSecret(existing.webhookSecret) : crypto.randomBytes(32).toString('hex');
    await supportAutomation.saveConfig({ webhookSecret: encryptSecret(secret), driverGroupJid: group.id, driverGroupName: group.subject });
    await supportEvolution(`/webhook/set/${supportInstancePath}`, 'POST', { webhook: {
      enabled: true, url, byEvents: false, base64: false, events: ['MESSAGES_UPSERT', 'SEND_MESSAGE'], headers: { 'x-motoja-webhook-secret': secret }
    } });
    const verified = await supportEvolution(`/webhook/find/${supportInstancePath}`);
    const saved = verified.webhook || verified;
    if (!saved.enabled || saved.url !== url || saved.headers?.['x-motoja-webhook-secret'] !== secret || !saved.events?.includes('MESSAGES_UPSERT')) throw new Error('webhook_nao_confirmado');
    await supportAutomation.saveConfig({ enabled: true, groupAlerts: true, activatedAt: Date.now() });
    return res.json({ ok: true, enabled: true, phone: SUPPORT_PHONE, groupName: group.subject });
  } catch {
    return res.status(503).json({ error: 'integracao_whatsapp_indisponivel', message: 'Não consegui confirmar a configuração. Confira a conexão da Evolution e tente novamente.' });
  }
});

// Manda uma mensagem de teste no grupo dos motoboys para conferir se o WhatsApp esta entregando.
app.post('/api/admin/support-automation/test-group', authLimiter, assertOwner, async (_req, res) => {
  const settings = await supportAutomation.config(true).catch(() => ({}));
  if (!settings.driverGroupJid) return res.status(409).json({ error: 'grupo_nao_configurado', message: 'O grupo dos motoboys ainda nao foi configurado. Toque em Ativar atendimento e avisos nos grupos.' });
  try {
    await supportEvolution(`/message/sendText/${supportInstancePath}`, 'POST', { number: settings.driverGroupJid, text: 'Teste Nexus MotoJá: os avisos de corridas e entregas estão chegando neste grupo.' });
    supportAutomation.recordGroupNotice('sent');
    return res.json({ ok: true, message: 'Mensagem de teste enviada no grupo.' });
  } catch (error) {
    supportAutomation.recordGroupNotice('failed', error?.message || 'erro_desconhecido');
    const connection = await supportWhatsappConnection();
    return res.status(503).json({ error: 'teste_grupo_falhou', message: connection.connected
      ? `O WhatsApp esta conectado, mas o envio no grupo falhou (${String(error?.message || 'erro').slice(0, 80)}). Confira se o numero do suporte ainda esta no grupo e se pode enviar mensagens.`
      : 'O WhatsApp do suporte esta desconectado da integracao. Leia o QR Code de novo na Evolution e depois toque em Enviar teste no grupo.' });
  }
});

app.post('/api/admin/support-automation/pause', authLimiter, assertOwner, async (_req, res, next) => {
  try { await supportAutomation.saveConfig({ enabled: false, groupAlerts: false }); res.json({ ok: true }); }
  catch (error) { next(error); }
});

app.post('/api/jobs/cleanup', assertAdmin, async (_req, res, next) => {
  try {
    res.json(await cleanupRides());
  } catch (error) {
    next(error);
  }
});

async function scheduledCleanup() {
  if (cleanupRunning) return;
  cleanupRunning = true;
  try {
    await cleanupRides();
  } catch (error) {
    console.error('cleanup failed', error);
  } finally {
    cleanupRunning = false;
  }
}

setInterval(() => dbUsage.run('rotina: limpeza das corridas', scheduledCleanup), CLEANUP_INTERVAL_MS);

// Economia do banco: os avisos do grupo so procuram chamadas quando existe chamada aberta
// (a lista aberta e a mesma, compartilhada, que os motoboys usam).
setInterval(() => dbUsage.run('rotina: avisos nos grupos', async () => {
  try {
    const [rides, deliveries] = await Promise.all([openJobsSnapshot('corridas'), openJobsSnapshot('entregas')]);
    if (!rides.length && !deliveries.length) return;
  } catch { /* na duvida, roda */ }
  supportAutomation.tick().catch(() => console.error('support automation tick failed'));
}), 60 * 1000);

// Avisos das corridas pedidas pelo WhatsApp (motoboy chegou, ninguem aceitou, finalizada).
let bookingTickRunning = false;
// Sem corrida pedida pelo WhatsApp em andamento: confere so a cada 3 min (ou na hora em que
// chega mensagem no WhatsApp), em vez de a cada 30 s.
let bookingIdleUntil = 0;
let bookingDirty = true;
setInterval(() => dbUsage.run('rotina: corridas pedidas pelo WhatsApp', async () => {
  if (bookingTickRunning) return;
  if (!bookingDirty && Date.now() < bookingIdleUntil) return;
  bookingTickRunning = true;
  try {
    const settings = await supportAutomation.config();
    if (settings.enabled && settings.pedidoWhatsapp !== false) {
      bookingDirty = false;
      const ativas = await whatsappBooking.tick({ sendText: sendEvolutionText });
      // Com o espelho ao vivo, qualquer mudanca numa corrida do WhatsApp marca bookingDirty na hora;
      // sem corrida dessas, a conferida de seguranca fica a cada 20 min (antes a cada 3 min).
      bookingIdleUntil = ativas ? 0 : Date.now() + (liveJobs.ready('corridas') ? 20 : 3) * 60 * 1000;
    }
  } catch (error) {
    console.error('whatsapp booking tick failed', String(error?.message || '').slice(0, 120));
  } finally {
    bookingTickRunning = false;
  }
}), 30 * 1000);

setInterval(() => dbUsage.run('rotina: lembrete dos clientes', () => {
  runCustomerReminderTick().catch((error) => console.error('customer reminder failed', error));
}), 60 * 1000);

// Os planos com motoboy fixo finalizam por timer na memoria; esta conferida e so a rede de
// seguranca depois de reiniciar o servidor (antes a cada 30 s, agora a cada 3 min).
setInterval(() => dbUsage.run('rotina: planos com motoboy fixo', () => {
  runPlanAutoFinishTick().catch((error) => console.error('plan auto finish tick failed', error));
}), 3 * 60 * 1000);
runCustomerReminderTick().catch((error) => console.error('customer reminder startup failed', error));


app.use((error, _req, res, _next) => {
  console.error(error);
  const quotaExceeded = Number(error?.code) === 8 || String(error?.code || '').toUpperCase() === 'RESOURCE_EXHAUSTED';
  if (quotaExceeded) {
    return res.status(503).json({
      error: 'banco_temporariamente_indisponivel',
      message: 'O banco atingiu o limite temporario de uso. Tente novamente mais tarde ou fale com o suporte.'
    });
  }
  const status = Number(error.status || 500);
  res.status(status).json({
    error: error.code || 'internal_error',
    message: status >= 500 ? 'Erro interno. Tente novamente ou fale com o suporte.' : error.message,
    currentStatus: error.currentStatus || undefined,
    motoboy: error.motoboy || undefined,
    codigoConferido: error.codigoConferido || undefined
  });
});

httpServer.listen(PORT, () => {
  console.log(`MotoJa Conchal backend listening on ${PORT}`);
  // Ruas das cidades atendidas carregadas logo depois de subir, uma cidade por vez (Araras leva ~2 s), e nao na
  // primeira busca de endereco de um cliente.
  Object.keys(GAZETTEER_CITIES).forEach((city, index) => setTimeout(() => {
    try { gazetteerFor(city); } catch (error) { console.error("street list preload failed", city, error?.message); }
  }, 3000 + index * 1500));
  // Espelho ao vivo das corridas/entregas em andamento (LIVE_JOBS=off desliga e volta a consultar o banco).
  if (process.env.LIVE_JOBS !== 'off') dbUsage.run('espelho ao vivo (corridas e entregas em andamento)', () => liveJobs.start());
  restoreDbUsage().catch((error) => console.error('db usage restore failed', error?.message));
  if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_WEBHOOK !== 'off') {
    driverTelegram.setWebhook(`${BACKEND_BASE_URL}/api/telegram/webhook`, telegramWebhookSecret())
      .then(() => console.log('telegram webhook ok'))
      .catch((error) => console.error('telegram webhook failed', error?.message));
  }
  restoreDriverAvailability()
    .then((count) => console.log('driver availability restored', count))
    .catch((error) => console.error('driver availability restore failed', error));
  loadKnownPlaces()
    .then((count) => console.log('known places loaded', count))
    .catch((error) => console.error('known places load failed', error?.message));
  repairUnsettledRideDebts()
    .then((result) => console.log('ride debt repair', result))
    .catch((error) => console.error('ride debt repair failed', error?.message));
  backfillActivePlanActivations()
    .then((count) => console.log('plan activations backfilled', count))
    .catch((error) => console.error('plan activations backfill failed', error));
  manualDeliveryDateMigrationStatus = { status: 'running' };
  migrateManualDeliveryEarningDates()
    .then((result) => {
      manualDeliveryDateMigrationStatus = { status: 'completed', ...result };
      console.log('manual delivery date migration', result);
    })
    .catch((error) => {
      manualDeliveryDateMigrationStatus = { status: 'error' };
      console.error('manual delivery date migration failed', error);
    });
});
