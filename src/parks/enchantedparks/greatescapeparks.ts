import {EnchantedParks} from './enchantedparks.js';
import {destinationController} from '../../destinationRegistry.js';
import type {DestinationConstructor} from '../../destination.js';
import locations from './locations/greatescapeparks.json' with {type: 'json'};

@destinationController({category: ['Enchanted Parks', 'Great Escape Parks']})
export class GreatEscapeParks extends EnchantedParks {
  /** The site lists next season's days (May to October) before the turn of the year. */
  protected override scheduleDaysAhead = 365;

  constructor(options?: DestinationConstructor) {
    super({
      ...options,
      config: {
        destinationId: 'enchantedparks_greatescapeparks',
        destinationName: 'Great Escape',
        timezone: 'America/New_York',
        ...(options?.config ?? {}),
      },
    });
    this.attractionLocations = locations;
    // The Great Escape's water park is a separate site ("Whitewater Bay") in
    // the live feed; include both so its rides get status too.
    this.liveStatusSiteIds ??= [
      'd0437b8a-ca50-4fed-9f8e-fcd50b2af04b', // Great Escape
      'ca6dc180-e3ef-4151-9c12-6cea9c43204d', // Whitewater Bay
    ];
    this.destinationLocation ??= {latitude: 43.3506, longitude: -73.6889};
    this.themePark ??= {
      id: 'enchantedparks_park_GE',
      code: 'GE',
      name: 'Great Escape',
      ridesPath: 'attractions',
      scheduleCategory: 'Park Hours',
      location: {latitude: 43.3506, longitude: -73.6889},
    };
    this.waterPark ??= {
      id: 'enchantedparks_park_HHGE',
      code: 'HHGE',
      // Hurricane Harbor until the 2026 change of operator. The site calls it this now.
      name: 'Outdoor Waterpark',
      ridesPath: 'water-park',
      // No ridesCategory: the site's water-park category tags one more ride
      // (wahoo-racer) than the water-park listing, which files it under the
      // theme park. Falling back to the category would move that ride between
      // parks whenever the listing blipped, so this park relies on its listing.
      scheduleCategory: 'Waterpark Hours',
      location: {latitude: 43.3506, longitude: -73.6889},
    };
  }
}
