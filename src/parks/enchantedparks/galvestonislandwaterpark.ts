import {EnchantedParks} from './enchantedparks.js';
import {destinationController} from '../../destinationRegistry.js';
import type {DestinationConstructor} from '../../destination.js';
import locations from './locations/galvestonislandwaterpark.json' with {type: 'json'};

@destinationController({category: ['Enchanted Parks', 'Galveston Island Waterpark']})
export class GalvestonIslandWaterpark extends EnchantedParks {
  /** Summer only: next season is more than 90 days off for most of the winter. */
  protected override scheduleDaysAhead = 365;

  constructor(options?: DestinationConstructor) {
    super({
      ...options,
      config: {
        destinationId: 'enchantedparks_galvestonislandwaterpark',
        destinationName: 'Galveston Island Waterpark',
        timezone: 'America/Chicago',
        ...(options?.config ?? {}),
      },
    });
    this.attractionLocations = locations;
    this.liveStatusSiteIds ??= ['33fd9067-be6d-4cdd-aa28-ae098d460147']; // Galveston
    this.destinationLocation ??= {latitude: 29.2767, longitude: -94.8231};
    // Water-park-only destination: the upstream site exposes a single
    // `/rides-and-experiences/attractions/` list under the "Waterpark Hours"
    // schedule category, with no separate theme-park surface. We register it
    // as the only park rather than splitting into theme/water.
    this.waterPark ??= {
      id: 'enchantedparks_park_GIWP',
      code: 'GIWP',
      name: 'Galveston Island Waterpark',
      ridesPath: 'attractions',
      scheduleCategory: 'Waterpark Hours',
      location: {latitude: 29.2767, longitude: -94.8231},
    };
  }
}
