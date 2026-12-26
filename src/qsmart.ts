/**
 * Fast lane prices for parks that sell them in the same kind of web shop.
 *
 * The shop has a list of products with their price, for one operating day, and
 * a list of rides with their current state.
 *
 * A park extends {@link QsmartDestination}, sets its `qsmart*` fields, and calls
 * `addQsmartPrices()` for its live data and `addQsmartPasses()` for its schedule.
 */

import {CacheLib} from './cache.js';
import config from './config.js';
import {formatDate} from './datetime.js';
import {Destination} from './destination.js';
import {http, type HTTPObj} from './http.js';
import {getHttpInstanceId, httpTimeoutMs} from './httpProxy.js';
import type {EntitySchedule, LiveData, ReturnTimeState} from '@themeparks/typelib';

/** A product as the shop lists it, with only the fields used here. */
export interface QsmartAddon {
  id: string;
  name: string;
  /**
   * Access that other products build on. It is often free, but some parks also
   * sell their passes as such a product, so one with a price is still a pass.
   */
  core: boolean;
  /** Products that are switched off stay in the list. */
  disabled: boolean;
  /** Number left to sell, or null if there is no limit. */
  stock: number | null;
  /**
   * Prices in euros. `default` is the normal price, the others are for guests
   * who upgrade from another product.
   */
  prices: Record<string, number>;
  /** What a pass contains. Empty for a single ride. */
  sockets: unknown[];
  /** The ride a single ride product is for. */
  reservations: {attractionId: string}[];
  sellFrom: string | null;
  sellTo: string | null;
  /** When it can be used, on the operating day the list is for. */
  reserveFrom: string | null;
  reserveTo: string | null;
}

export interface QsmartProduct {
  id: string;
  name: string;
  /** Price in cents. */
  price: number;
  /** Ride id in the shop for a single ride, or null for a pass. */
  rideId: string | null;
  /**
   * State of that ride in the shop. Left out if the shop does not list the
   * ride, and null if the states could not be read.
   */
  rideState?: string | null;
  soldOut: boolean;
  /** Operating day in the park's own time (YYYY-MM-DD). */
  date: string;
  /** Start of the sale as the shop sets it, or null if it does not set one. */
  sellFrom: string | null;
  /** Start and end of the sale, as ISO timestamps. */
  saleStart: string;
  saleEnd: string;
}

/** The shop puts invisible spaces in front of names to sort them. */
const cleanName = (name: unknown) =>
  String(name ?? '').replace(/[\u200B-\u200F\uFEFF]/g, '').replace(/\s+/g, ' ').trim();

/**
 * Read the passes and single rides that have a price. Products that are
 * switched off, free or not tied to an operating day are left out, and so are
 * those in `ignore`: a ride id for every product of a ride, or a product id.
 *
 * Throws if the response is not a product list, because an empty list means
 * that nothing is sold.
 */
export function parseQsmartProducts(addons: unknown, ignore: readonly string[] = []): QsmartProduct[] {
  if (!Array.isArray(addons)) throw new Error('Qsmart: the response is not a product list');

  const products: QsmartProduct[] = [];
  for (const addon of addons as QsmartAddon[]) {
    const price = Math.round(Number(addon.prices?.default) * 100);
    if (addon.disabled || !Number.isFinite(price) || price <= 0) continue;
    if (!addon.reserveFrom || !addon.reserveTo) continue;

    const isPass = (addon.sockets ?? []).length > 0;
    const isSingleRide = !isPass && !addon.core && addon.reservations?.length === 1;
    if (!isPass && !isSingleRide) continue;

    const rideId = isSingleRide ? addon.reservations[0].attractionId : null;
    if (ignore.includes(addon.id) || (rideId !== null && ignore.includes(rideId))) continue;

    const {sellFrom, sellTo, reserveFrom, reserveTo} = addon;
    products.push({
      id: addon.id,
      name: cleanName(addon.name),
      price,
      rideId,
      soldOut: addon.stock === 0,
      date: reserveFrom.slice(0, 10),
      sellFrom: sellFrom ?? null,
      saleStart: sellFrom ?? reserveFrom,
      saleEnd: sellTo && Date.parse(sellTo) < Date.parse(reserveTo) ? sellTo : reserveTo,
    });
  }
  return products;
}

/**
 * Read the state of every ride, by its ride id in the shop.
 *
 * Throws if the response is not a ride list.
 */
export function parseQsmartRideStates(rides: unknown): Map<string, string> {
  if (!Array.isArray(rides)) throw new Error('Qsmart: the response is not a ride list');
  return new Map((rides as {id: string; state: string}[]).map(({id, state}) => [id, state]));
}

/** Ride states that stop the sale for now. */
const FULL_STATES = ['full', 'full_and_closed'];
/** Ride states that mean the ride is closed. */
const CLOSED_STATES = ['closed', 'closed_indefinitely', 'not_operational'];

/**
 * The state of a single ride product whose sale has started, or null if it
 * should not be published.
 *
 * The shop does not tell whether something that is sold out or full comes back
 * later that day. It often does, so that is `TEMP_FULL`. Only the end of the
 * sale is `FINISHED`. That is checked first, because a ride can stay open in
 * the shop after closing time.
 *
 * Without the ride states a ride that is full cannot be told from one that is
 * on sale, so nothing is published for it instead of a wrong `AVAILABLE`.
 */
export function qsmartSaleState(product: QsmartProduct, now: number): ReturnTimeState | null {
  const {saleEnd, soldOut, rideState} = product;
  if (now > Date.parse(saleEnd)) return 'FINISHED';
  if (soldOut) return 'TEMP_FULL';
  if (rideState === null) return null;
  if (rideState === undefined) return 'AVAILABLE';
  if (FULL_STATES.includes(rideState)) return 'TEMP_FULL';
  return CLOSED_STATES.includes(rideState) ? null : 'AVAILABLE';
}

/**
 * Whether a pass can be bought now. A pass for the next operating day is
 * already on sale, unless the shop sets a start for the sale.
 */
export function isQsmartPassAvailable(product: QsmartProduct, now: number): boolean {
  const {sellFrom, saleEnd, soldOut} = product;
  if (soldOut || now > Date.parse(saleEnd)) return false;
  return sellFrom === null || now >= Date.parse(sellFrom);
}

/**
 * Ride id in the shop to entity id. Each park has its own table.
 *
 * The rides cannot be matched by name: some have another name in the shop, and
 * some parks have two rides with the same name and different prices.
 */
export type QsmartRideIds = Readonly<Record<string, string>>;

export interface QsmartRideLinks {
  /** The single ride product to publish, by entity id. */
  byEntityId: Map<string, QsmartProduct>;
  /** Single rides that are not in the table. */
  unknown: QsmartProduct[];
}

/**
 * Link the single rides to entities. Passes are skipped. Without a table the
 * ride ids in the shop are used as entity ids.
 *
 * When a ride is sold as more than one product, the most expensive one is
 * kept: the other one is a discount for some guests, such as pass holders.
 */
export function linkQsmartRides(
  products: readonly QsmartProduct[],
  rideIds?: QsmartRideIds,
): QsmartRideLinks {
  const byEntityId = new Map<string, QsmartProduct>();
  const unknown: QsmartProduct[] = [];

  for (const product of products) {
    const {rideId} = product;
    if (rideId === null) continue;

    if (rideIds && !Object.hasOwn(rideIds, rideId)) {
      unknown.push(product);
      continue;
    }
    const entityId = rideIds ? rideIds[rideId] : rideId;
    if (product.price > (byEntityId.get(entityId)?.price ?? 0)) byEntityId.set(entityId, product);
  }
  return {byEntityId, unknown};
}

/**
 * How long to wait for the shop, in milliseconds. The live data waits for it
 * too, so a shop that does not answer must not hold up the wait times for long.
 */
const QSMART_TIMEOUT_MS = 10_000;

/** Base class for a destination with this kind of web shop. */
@config
export class QsmartDestination extends Destination {
  /** Address of the shop. Without it nothing is requested or published. */
  @config qsmartBase: string = '';
  /** How long the prices are kept before they are requested again, in seconds. */
  @config qsmartCacheSeconds: number = 300;

  /** What the park calls its fast lane, put in front of the name of a pass. */
  protected qsmartName: string = 'Fast Lane';
  /** Leave this out if the ride ids in the shop are the entity ids. */
  protected qsmartRides?: QsmartRideIds;
  /**
   * Ride and product ids that get no price. Everything else that is sold is
   * published, so this is the place for products that are not a fast lane.
   */
  protected qsmartIgnore: readonly string[] = [];

  private readonly warnedQsmartRides = new Set<string>();

  // Not retried: a failed read is tried again when the cached result expires.
  @http({retries: 0})
  async fetchQsmartProducts(site: string): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: new URL('api/api/guest/addons', site).href,
      options: {json: true, timeoutMs: Math.min(QSMART_TIMEOUT_MS, httpTimeoutMs())},
    } as any as HTTPObj;
  }

  // Not retried: a failed read is tried again when the cached result expires.
  @http({retries: 0})
  async fetchQsmartRides(site: string): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: new URL('api/api/guest/rides', site).href,
      options: {json: true, timeoutMs: Math.min(QSMART_TIMEOUT_MS, httpTimeoutMs())},
    } as any as HTTPObj;
  }

  /** Get the state of every ride, or null if they cannot be read. */
  private async loadQsmartRideStates(site: string): Promise<Map<string, string> | null> {
    try {
      const resp = await this.fetchQsmartRides(site);
      return parseQsmartRideStates(await resp.json());
    } catch (err) {
      console.warn(`[${this.constructor.name}] Qsmart ride states unavailable: ${err}`);
      return null;
    }
  }

  /**
   * Get the passes and single rides, or none if they cannot be read. Without
   * the ride states the passes are still published, see `qsmartSaleState()`
   * for the rides.
   */
  async loadQsmartProducts(site: string): Promise<QsmartProduct[]> {
    try {
      const [resp, rideStates] = await Promise.all([
        this.fetchQsmartProducts(site),
        this.loadQsmartRideStates(site),
      ]);
      return parseQsmartProducts(await resp.json(), this.qsmartIgnore).map((product) => {
        if (product.rideId === null) return product;
        const rideState = rideStates === null ? null : rideStates.get(product.rideId);
        return rideState === undefined ? product : {...product, rideState};
      });
    } catch (err) {
      console.warn(`[${this.constructor.name}] Qsmart prices unavailable: ${err}`);
      return [];
    }
  }

  /**
   * The products from the cache. An empty result of a failed request is cached
   * too: the live data waits for the requests, so a shop that does not answer
   * would otherwise delay every wait time update.
   */
  private async getQsmartProducts(): Promise<QsmartProduct[]> {
    const site = this.qsmartBase;
    if (!site) return [];
    const className = this.constructor.name;
    return CacheLib.wrap(
      `${className}:loadQsmartProducts`,
      () => this.loadQsmartProducts(site),
      this.qsmartCacheSeconds,
      () => ({className, methodName: 'loadQsmartProducts', instanceId: getHttpInstanceId(this)}),
    );
  }

  /**
   * Add the single ride prices to the rides that are operating. Whether a ride
   * is open comes from the live data, because the shop can lag behind it.
   *
   * When the park is closed the shop still lists the products of the last or
   * the next operating day. So nothing is published before the sale starts or
   * on another day.
   *
   * The shop is not asked while no ride is operating, such as at night and on
   * days that the park is closed, because no price would be published then.
   */
  protected async addQsmartPrices(liveData: LiveData[]): Promise<void> {
    if (!liveData.some((entry) => entry.status === 'OPERATING')) return;

    const now = Date.now();
    const today = formatDate(new Date(now), this.timezone);

    const {byEntityId, unknown} = linkQsmartRides(await this.getQsmartProducts(), this.qsmartRides);
    this.warnUnknownQsmartRides(unknown);

    for (const [entityId, product] of byEntityId) {
      if (product.date > today || now < Date.parse(product.saleStart)) continue;
      // An operating day can run past midnight, so yesterday's list still counts until it ends.
      if (product.date < today && now > Date.parse(product.saleEnd)) continue;

      const ld = liveData.find((entry) => entry.id === entityId);
      if (ld?.status !== 'OPERATING') continue;

      const state = qsmartSaleState(product, now);
      if (state === null) continue;
      ld.queue = {
        ...ld.queue,
        PAID_RETURN_TIME: this.buildPaidReturnTimeQueue(state, null, null, 'EUR', product.price),
      };
    }
  }

  /**
   * Get the schedule of a park with the passes added to the operating day they
   * are sold for: today, or the next one.
   */
  protected async addQsmartPasses(schedule: EntitySchedule['schedule']): Promise<EntitySchedule['schedule']> {
    const now = Date.now();
    const passes = (await this.getQsmartProducts()).filter((product) => product.rideId === null);

    return schedule.map((entry) => {
      const purchases = passes
        .filter((pass) => pass.date === entry.date && entry.type === 'OPERATING')
        .map((pass) => ({
          type: 'PACKAGE' as const,
          id: `qsmart-${pass.id}`,
          name: pass.name.includes(this.qsmartName) ? pass.name : `${this.qsmartName} ${pass.name}`,
          price: {amount: pass.price, currency: 'EUR' as const},
          available: isQsmartPassAvailable(pass, now),
        }));
      return purchases.length > 0 ? {...entry, purchases} : entry;
    });
  }

  /** Report a ride that has to be added to the table or the ignore list, once. */
  private warnUnknownQsmartRides(unknown: QsmartProduct[]): void {
    const added = unknown.filter(({rideId}) => !this.warnedQsmartRides.has(rideId!));
    if (added.length === 0) return;
    for (const {rideId} of added) this.warnedQsmartRides.add(rideId!);
    console.warn(
      `[${this.constructor.name}] Qsmart sells an unknown ride: ${added.map((p) => `${p.name} (${p.rideId})`).join(', ')}`,
    );
  }
}
