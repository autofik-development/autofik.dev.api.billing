import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { medusaConfig } from '../config/medusaConfig';
import { Plan, PlanFeature } from '../entities/plan';
import { BillingCycle, PlanTier, UserRole } from '../enum';
import { errorMessage } from '../utils/errorUtils';

type MedusaPlanFeature = {
  feature?: string;
  displayOrder?: number;
};

type MedusaPlan = {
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
  qrImage?: string;
  qr_image?: string | null;
  deepLink?: string;
  deep_link?: string | null;
  features?: MedusaPlanFeature[] | { items?: string[] };
  metadata?: Record<string, unknown> | null;
};

@Injectable()
export class MedusaPlanService {
  private readonly logger = new Logger(MedusaPlanService.name);
  private readonly config = medusaConfig();

  async getPlan(planId: string, userRole?: UserRole): Promise<Plan> {
    const normalizedPlanId = planId?.trim();

    if (!normalizedPlanId) {
      throw new BadRequestException('planId is required');
    }

    const medusaPlan = (await this.getMedusaPlans()).find(
      (candidate) =>
        candidate.id === normalizedPlanId ||
        candidate.key === normalizedPlanId ||
        candidate.slug === normalizedPlanId,
    );

    if (!medusaPlan) {
      throw new NotFoundException(`Plan with id ${normalizedPlanId} not found`);
    }

    const plan = this.toPlan(medusaPlan);
    this.assertUsablePlan(plan);

    if (userRole && plan.userRole && plan.userRole !== userRole) {
      throw new ForbiddenException('Plan is not available for this user role');
    }

    return plan;
  }

  private async getMedusaPlans(): Promise<MedusaPlan[]> {
    const response = await this.fetchJson<{
      plans?: MedusaPlan[];
      data?: { plans?: MedusaPlan[] };
    }>('/store/plans');

    const plans = response?.data?.plans ?? response?.plans;

    // Anything that is not a list of plan objects is an unusable catalog.
    return Array.isArray(plans)
      ? plans.filter(
          (candidate): candidate is MedusaPlan =>
            candidate !== null && typeof candidate === 'object',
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
        `Medusa returned an unusable plan id=${String(plan.id)} price=${String(plan.price)} tokenCredit=${String(plan.tokenCredit)}`,
      );

      throw new ServiceUnavailableException(
        'Medusa plan service returned an invalid plan',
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

    try {
      response = await fetch(`${this.config.baseUrl}${path}`, {
        headers: {
          'x-publishable-api-key': this.config.publishableKey,
        },
        signal,
      });
      bodyText = await response.text();
    } catch (error) {
      this.logger.error(
        `Medusa request failed path=${path}: ${errorMessage(error)}`,
      );

      throw new ServiceUnavailableException(
        'Medusa plan service is unavailable',
      );
    }

    const body = this.parseJsonBody(bodyText);
    const message = this.getResponseMessage(body);

    if (response.status === 400) {
      this.logger.warn(
        `Medusa request rejected path=${path}: ${message ?? 'no message'}`,
      );

      throw new BadRequestException(
        message ?? `Medusa plan service rejected request ${path}`,
      );
    }

    if (response.status === 404) {
      this.logger.warn(`Medusa resource not found path=${path}`);

      throw new NotFoundException(message ?? 'Plan not found');
    }

    if (!response.ok) {
      this.logger.error(
        `Medusa request failed path=${path} status=${response.status}: ${message ?? 'no message'}`,
      );

      throw new ServiceUnavailableException(
        message ?? `Medusa plan service returned ${response.status}`,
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

  private toPlan(plan: MedusaPlan): Plan {
    const metadata = plan.metadata ?? {};

    return {
      id: plan.id,
      name: plan.name,
      description: plan.description,
      tier: this.toTier(plan.tier ?? metadata.tier, plan.key),
      userRole: this.toUserRole(
        plan.userRole ?? plan.role ?? metadata.user_role ?? metadata.userRole,
      ),
      price: Number(plan.price ?? 0),
      currency: this.toCurrency(plan.currency ?? plan.currency_code),
      tokenCredit: this.toOptionalNumber(
        plan.tokenCredit ??
          metadata.token_credit ??
          metadata.tokenCredit ??
          plan.yearly_tokens,
      ),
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
    features?: MedusaPlanFeature[] | { items?: string[] },
  ): PlanFeature[] | undefined {
    // Medusa returns `{ items: string[] }`; the object array is a legacy shape.
    if (!Array.isArray(features)) {
      const items = features?.items;

      if (!Array.isArray(items)) {
        return undefined;
      }

      const mappedItems = items
        .filter((item): item is string => typeof item === 'string')
        .map((item, index) => ({ feature: item, displayOrder: index + 1 }));

      return mappedItems.length > 0 ? mappedItems : undefined;
    }

    const mapped = features
      .filter(
        (entry): entry is MedusaPlanFeature & { feature: string } =>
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
