import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  planServiceConfig,
  PLAN_SERVICE_PLANS_PATH,
} from '../config/plan-service.config';
import { Plan, PlanFeature } from '../entities/plan.entity';
import { BillingCycle, PlanTier, UserRole } from '../enum';
import { withSpan } from '../graphql/plugin/span-tracing';
import { errorMessage } from '../utils/error.util';
import { RedisService } from '../utils/redis.service';
import { planRoleMatches } from '../utils/user-role.util';

/** How long one catalogue read answers every request. Default 5 minutes. */
const PLAN_CACHE_TTL_SECONDS = positiveSeconds(
  process.env.PLAN_CACHE_TTL_SECONDS,
  300,
);
/**
 * How often the catalogue is re-read in the background, before it expires,
 * so a request almost never finds the cache empty. Default: a minute before
 * the TTL ends (4 minutes for the 5-minute default).
 */
const PLAN_CACHE_REFRESH_SECONDS = positiveSeconds(
  process.env.PLAN_CACHE_REFRESH_SECONDS,
  Math.max(
    PLAN_CACHE_TTL_SECONDS - 60,
    Math.ceil(PLAN_CACHE_TTL_SECONDS * 0.8),
  ),
);
/** While the super admin is down, the last good catalogue is reused this long before asking again. */
const PLAN_FALLBACK_TTL_SECONDS = 30;
/** One background refresh per this window across every instance. */
const PLAN_REFRESH_LOCK_SECONDS = 30;

// Billing's own keys: subscription caches the same catalogue under
// plans:catalog in its own Redis.
const PLANS_CACHE_KEY = 'billing-plans:catalog';
/** No TTL: what is served when the super admin is down and the cache expired. */
const PLANS_LAST_GOOD_KEY = 'billing-plans:last-good';
const PLANS_REFRESH_LOCK_KEY = 'billing-plans:refresh-lock';

function positiveSeconds(value: string | undefined, fallback: number): number {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : fallback;
}

type CatalogPlanFeature = {
  feature?: string;
  displayOrder?: number;
};

type CatalogPlan = {
  id: string;
  key?: string;
  slug?: string;
  name?: string;
  description?: string;
  price?: number;
  currency?: string;
  currency_code?: string;
  billingCycle?: string;
  billing_cycle?: string;
  tier?: string;
  userRole?: string;
  role?: string;
  tokenCredit?: number;
  yearly_tokens?: number;
  isUnlimited?: boolean;
  is_unlimited?: boolean;
  is_active?: boolean;
  isActive?: boolean;
  qrImage?: string;
  qr_image?: string | null;
  deepLink?: string;
  deep_link?: string | null;
  features?: CatalogPlanFeature[] | { items?: string[] | Record<string, string> };
  metadata?: Record<string, unknown> | null;
};

@Injectable()
export class PlanService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PlanService.name);
  private readonly config = planServiceConfig();
  // The catalogue read in progress in this instance: requests that find the
  // cache empty at the same moment share it instead of each calling.
  private loading?: Promise<CatalogPlan[]>;
  private refreshTimer?: NodeJS.Timeout;

  constructor(private readonly redisService: RedisService) {}

  onModuleInit(): void {
    this.refreshTimer = setInterval(
      () => void this.refreshInBackground(),
      PLAN_CACHE_REFRESH_SECONDS * 1000,
    );
    // Never keeps the process alive on its own (shutdown, tests).
    this.refreshTimer.unref();
    this.logger.log(
      `Plan cache: ttl=${PLAN_CACHE_TTL_SECONDS}s, background refresh every ${PLAN_CACHE_REFRESH_SECONDS}s`,
    );
  }

  onModuleDestroy(): void {
    clearInterval(this.refreshTimer);
  }

  /**
   * Re-reads the catalogue before the cache expires. Only the instance that
   * takes the Redis lock calls the super admin; the others skip this round.
   * A failure is logged and the current cache keeps serving until it expires.
   */
  async refreshInBackground(): Promise<void> {
    if (!this.config.baseUrl) {
      return;
    }

    try {
      const won = await this.redisService.setIfAbsent(
        PLANS_REFRESH_LOCK_KEY,
        1,
        PLAN_REFRESH_LOCK_SECONDS,
      );
      if (!won) {
        return;
      }

      const plans = await this.loadFromSuperAdmin();
      this.logger.log(
        `Plan cache refreshed in background: ${plans.length} plans`,
      );
    } catch (error) {
      this.logger.warn(
        `Background plan refresh failed: ${errorMessage(error)}`,
      );
    }
  }

  async getPlan(planId: string, userRole?: UserRole): Promise<Plan> {
    const normalizedPlanId = planId?.trim();

    if (!normalizedPlanId) {
      throw new BadRequestException('planId is required');
    }

    const catalogPlan = (await this.getCatalogPlans()).find(
      (candidate) =>
        candidate.id === normalizedPlanId ||
        candidate.key === normalizedPlanId ||
        candidate.slug === normalizedPlanId,
    );

    if (!catalogPlan) {
      throw new NotFoundException(`Plan with id ${normalizedPlanId} not found`);
    }

    const plan = this.toPlan(catalogPlan);
    this.assertUsablePlan(plan);

    // Spellings differ (SSO "user" vs the catalogue's "CUSTOMER"), so the
    // account type is compared, not the text (see planRoleMatches).
    if (
      userRole &&
      plan.userRole &&
      !planRoleMatches(plan.userRole, userRole)
    ) {
      throw new ForbiddenException('Plan is not available for this user role');
    }

    return plan;
  }

  async getFreePlan(userRole: UserRole): Promise<Plan | undefined> {
    const plans = (await this.getCatalogPlans())
      .filter((candidate) => candidate.is_active !== false && candidate.isActive !== false)
      .map((candidate) => this.toPlan(candidate))
      .filter(
        (plan) =>
          plan.tier === 'Free' &&
          plan.price === 0 &&
          plan.userRole &&
          planRoleMatches(plan.userRole, userRole),
      );
    if (plans.length > 1) {
      throw new ServiceUnavailableException('Multiple eligible Free plans are configured');
    }
    const [plan] = plans;
    if (plan) this.assertUsablePlan(plan);
    return plan;
  }

  private async getCatalogPlans(): Promise<CatalogPlan[]> {
    const cached = await this.redisService.get<unknown>(PLANS_CACHE_KEY);
    if (cached) {
      return this.catalogPlans(cached);
    }

    return this.loadOnce();
  }

  /** One read at a time in this instance; concurrent callers share it. */
  private loadOnce(): Promise<CatalogPlan[]> {
    this.loading ??= this.loadWithFallback().finally(() => {
      this.loading = undefined;
    });
    return this.loading;
  }

  /**
   * Reads the super admin. If it fails, the last good catalogue is served
   * (and cached briefly, so an outage does not mean one call per request).
   * With no last good catalogue the failure goes to the caller.
   */
  private async loadWithFallback(): Promise<CatalogPlan[]> {
    try {
      return await this.loadFromSuperAdmin();
    } catch (error) {
      const lastGood = await this.redisService
        .get<unknown>(PLANS_LAST_GOOD_KEY)
        .catch((): undefined => undefined);
      if (!lastGood) {
        throw error;
      }

      const plans = this.catalogPlans(lastGood);
      this.logger.warn(
        `Plan service unavailable, serving the last good catalogue (${plans.length} plans): ${errorMessage(error)}`,
      );
      await this.redisService
        .set(PLANS_CACHE_KEY, plans, PLAN_FALLBACK_TTL_SECONDS)
        .catch((): undefined => undefined);
      return plans;
    }
  }

  /** Calls the super admin and stores the catalogue (and the last good copy). */
  private async loadFromSuperAdmin(): Promise<CatalogPlan[]> {
    const response = await this.fetchJson<{
      plans?: CatalogPlan[];
      data?: { plans?: CatalogPlan[] };
    }>(PLAN_SERVICE_PLANS_PATH);

    const plans = this.catalogPlans(response?.data?.plans ?? response?.plans);

    await this.redisService.set(PLANS_CACHE_KEY, plans, PLAN_CACHE_TTL_SECONDS);
    // An empty answer is cached like any other, but never replaces the last
    // good catalogue.
    if (plans.length > 0) {
      await this.redisService.set(PLANS_LAST_GOOD_KEY, plans);
    }
    return plans;
  }

  // Anything that is not a list of plan objects is an unusable catalog.
  private catalogPlans(candidate: unknown): CatalogPlan[] {
    return Array.isArray(candidate)
      ? candidate.filter(
          (entry): entry is CatalogPlan =>
            entry !== null && typeof entry === 'object',
        )
      : [];
  }

  // A plan's price and token credit are copied into billing rows, so a
  // malformed catalog entry (NaN / negative price, negative credit, non-string
  // id) must be refused here instead of being persisted.
  private assertUsablePlan(plan: Plan): void {
    const usable =
      typeof plan.id === 'string' &&
      plan.id.length > 0 &&
      Number.isFinite(plan.price) &&
      plan.price >= 0 &&
      (plan.tokenCredit === undefined || plan.tokenCredit >= 0);

    if (!usable) {
      this.logger.error(
        `Plan service returned an unusable plan id=${String(plan.id)} price=${String(plan.price)} tokenCredit=${String(plan.tokenCredit)}`,
      );

      throw new ServiceUnavailableException(
        'Plan service returned an invalid plan',
      );
    }
  }

  private async fetchJson<T>(path: string): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);

    try {
      return await this.requestJson<T>(path, controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  private async requestJson<T>(path: string, signal: AbortSignal): Promise<T> {
    let response: Response;
    let bodyText: string;

    if (!this.config.baseUrl) {
      this.logger.error('PLAN_SERVICE_URL is not set; plans cannot be read');
      throw new ServiceUnavailableException('Plan service is not configured');
    }

    try {
      response = await withSpan(
        'plan_service.request',
        () =>
          fetch(`${this.config.baseUrl}${path}`, {
            headers: {
              'X-Service-Key': this.config.serviceKey,
            },
            signal,
          }),
        { attributes: { 'plan_service.path': path, 'http.method': 'GET' } },
      );
      bodyText = await response.text();
    } catch (error) {
      this.logger.error(
        `Plan service request failed path=${path}: ${errorMessage(error)}`,
      );

      throw new ServiceUnavailableException('Plan service is unavailable');
    }

    const body = this.parseJsonBody(bodyText);
    const message = this.getResponseMessage(body);

    if (response.status === 400) {
      this.logger.warn(
        `Plan service request rejected path=${path}: ${message ?? 'no message'}`,
      );

      throw new BadRequestException(
        message ?? `Plan service rejected request ${path}`,
      );
    }

    if (response.status === 404) {
      this.logger.warn(`Plan service resource not found path=${path}`);

      throw new NotFoundException(message ?? 'Plan not found');
    }

    if (!response.ok) {
      this.logger.error(
        `Plan service request failed path=${path} status=${response.status}: ${message ?? 'no message'}`,
      );

      throw new ServiceUnavailableException(
        message ?? `Plan service returned ${response.status}`,
      );
    }

    return body as T;
  }

  private parseJsonBody(bodyText: string): unknown {
    if (!bodyText) {
      return {};
    }

    try {
      return JSON.parse(bodyText);
    } catch {
      return { message: bodyText };
    }
  }

  private getResponseMessage(body: unknown): string | undefined {
    if (!body || typeof body !== 'object') {
      return undefined;
    }

    const message = (body as { message?: unknown; error?: unknown }).message;
    const error = (body as { message?: unknown; error?: unknown }).error;

    if (typeof message === 'string') {
      return message;
    }

    return typeof error === 'string' ? error : undefined;
  }

  private toPlan(plan: CatalogPlan): Plan {
    const metadata = plan.metadata ?? {};
    const tier = this.toTier(plan.tier ?? metadata.tier, plan.key);
    const price = Number(plan.price ?? 0);
    const tokenCredit = this.toOptionalNumber(
      plan.tokenCredit ??
        metadata.token_credit ??
        metadata.tokenCredit ??
        plan.yearly_tokens,
    );
    const explicitUnlimited =
      plan.isUnlimited ??
      plan.is_unlimited ??
      metadata.isUnlimited ??
      metadata.is_unlimited ??
      metadata.unlimited;
    const isUnlimited =
      explicitUnlimited === true ||
      tier === 'Unlimited' ||
      (tier !== 'Free' &&
        price > 0 &&
        (tokenCredit === undefined || tokenCredit === 0));

    return {
      id: plan.id,
      name: plan.name,
      description: plan.description,
      tier,
      userRole: this.toUserRole(
        plan.userRole ?? plan.role ?? metadata.user_role ?? metadata.userRole,
      ),
      price,
      currency: this.toCurrency(plan.currency ?? plan.currency_code),
      tokenCredit,
      ...(isUnlimited ? { isUnlimited: true } : {}),
      billingCycle: this.toBillingCycle(
        plan.billingCycle ?? metadata.billing_cycle ?? metadata.billingCycle,
        plan.billing_cycle,
      ),
      qrImage: plan.qrImage ?? plan.qr_image ?? undefined,
      deepLink: plan.deepLink ?? plan.deep_link ?? undefined,
      features: this.toFeatures(plan.features),
    };
  }

  private toFeatures(
    features?: CatalogPlanFeature[] | { items?: string[] | Record<string, string> },
  ): PlanFeature[] | undefined {
    if (!Array.isArray(features)) {
      const items = features?.items;
      if (!items || typeof items !== 'object') {
        return undefined;
      }

      const mappedItems = Array.isArray(items)
        ? items
            .filter((item): item is string => typeof item === 'string')
            .map((feature, index) => ({ feature, displayOrder: index + 1 }))
        : Object.entries(items)
            .filter(
              ([key, feature]) =>
                /^[1-9]\d*$/.test(key) &&
                Number.isSafeInteger(Number(key)) &&
                typeof feature === 'string',
            )
            .map(([key, feature]) => ({ feature, displayOrder: Number(key) }))
            .sort((left, right) => left.displayOrder - right.displayOrder);

      return mappedItems.length > 0 ? mappedItems : undefined;
    }

    const mapped = features
      .filter(
        (entry): entry is CatalogPlanFeature & { feature: string } =>
          typeof entry?.feature === 'string',
      )
      .map((entry, index) => ({
        feature: entry.feature,
        displayOrder: this.toOptionalNumber(entry.displayOrder) ?? index + 1,
      }))
      .sort((left, right) => left.displayOrder - right.displayOrder);

    return mapped.length > 0 ? mapped : undefined;
  }

  private toCurrency(value: unknown): string | undefined {
    return typeof value === 'string'
      ? value.toUpperCase() || undefined
      : undefined;
  }

  private toOptionalNumber(value: unknown): number | undefined {
    if (value === undefined || value === null || value === '') {
      return undefined;
    }

    const number = Number(value);
    return Number.isFinite(number) ? number : undefined;
  }

  private toUserRole(value: unknown): UserRole | undefined {
    const normalized = String(value ?? '')
      .trim()
      .toUpperCase();

    return normalized || undefined;
  }

  private toTier(value: unknown, fallbackKey?: string): PlanTier {
    const normalized = String(value ?? fallbackKey ?? '')
      .trim()
      .toUpperCase();

    const tierByNormalized: Record<string, PlanTier> = {
      FREE: 'Free',
      STARTER: 'Starter',
      STANDARD: 'Standard',
      PRO: 'Pro',
      ACTIVE: 'Active',
      UNLIMITED: 'Unlimited',
      BASIC: 'Basic',
      PREMIUM: 'Premium',
      BUSINESS: 'Pro',
    };

    return tierByNormalized[normalized] ?? 'Standard';
  }

  private toBillingCycle(
    metadataCycle: unknown,
    interval?: unknown,
  ): BillingCycle {
    const normalized = String(metadataCycle ?? '')
      .trim()
      .toUpperCase();

    if (normalized === 'MONTHLY' || normalized === 'YEARLY') {
      return normalized as BillingCycle;
    }

    const intervalStr = String(interval ?? '')
      .trim()
      .toLowerCase();
    if (intervalStr === 'month' || intervalStr === 'monthly') {
      return 'MONTHLY';
    }

    if (intervalStr === 'year' || intervalStr === 'yearly') {
      return 'YEARLY';
    }

    return 'YEARLY';
  }
}
