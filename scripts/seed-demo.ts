/**
 * Fill a database with a believable demo: staff, buyers and suppliers with users at
 * every role, an offered and priced catalogue, and three months of trade in every
 * state — orders from basket and from quote, purchase orders, invoices, payments,
 * payables, open requests, leads and support grants.
 *
 *   yarn demo:seed            # into an empty database
 *   yarn demo:seed --reset    # wipe the previous demo first, then seed again
 *
 * Everything is made through the real API, booted in-process: the same permission
 * checks, RLS, serializers, audit and lifecycle tables as the SPA uses, so the data
 * can never be in a state the product could not produce. Only two things happen
 * out of band, as the owner role: the first Platform Admin (exactly as
 * `yarn staff:create` does — there is no endpoint for it) and, at the end, moving the
 * timestamps back so the activity is spread over the last few months instead of the
 * last minute.
 *
 * DEMO ONLY. Passwords are chosen, not generated, and are written to
 * ../DEMO_CREDENTIALS.md so a presenter can sign in as anyone. It refuses to run
 * under NODE_ENV=production.
 */
import 'dotenv/config';
import * as bcrypt from 'bcrypt';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Client } from 'pg';
import type { AddressInfo } from 'node:net';

if (process.env.NODE_ENV === 'production') {
  console.error('seed-demo refuses to run under NODE_ENV=production.');
  process.exit(1);
}
// The in-process API runs as it does under the e2e suite: no rate limit (the seed
// signs in two dozen users from one address) and no scheduler (sweeps are run
// explicitly at the end, after the timestamps have been moved).
process.env.NODE_ENV = 'test';

const RESET = process.argv.includes('--reset');
const CREDENTIALS_FILE = path.resolve(
  __dirname,
  '..',
  '..',
  'DEMO_CREDENTIALS.md',
);
const STAFF_DOMAIN = 'propanet.demo';

// ── Who ──────────────────────────────────────────────────────────────────────

interface Person {
  name: string;
  email: string;
  password: string;
  role: string;
}

const STAFF: Person[] = [
  {
    name: 'Layla Haddad',
    email: `admin@${STAFF_DOMAIN}`,
    password: 'Layla@Demo2026',
    role: 'Platform Admin',
  },
  {
    name: 'Omar Farouk',
    email: `ops@${STAFF_DOMAIN}`,
    password: 'Omar@Demo2026',
    role: 'Operations',
  },
  {
    name: 'Priya Nair',
    email: `finance@${STAFF_DOMAIN}`,
    password: 'Priya@Demo2026',
    role: 'Platform Finance',
  },
  {
    name: 'Daniel Okafor',
    email: `support@${STAFF_DOMAIN}`,
    password: 'Daniel@Demo2026',
    role: 'Support',
  },
];

interface DemoBusiness {
  key: string;
  name: string;
  slug: string;
  legalName: string;
  canBuy: boolean;
  canSell: boolean;
  taxId: string;
  phone: string;
  addressLine1: string;
  city: string;
  people: Person[]; // the first is the Owner
  id?: string;
}

const BUSINESSES: DemoBusiness[] = [
  {
    key: 'alnoor',
    name: 'Al Noor Hypermarkets',
    slug: 'al-noor-hypermarkets',
    legalName: 'Al Noor Hypermarkets LLC',
    canBuy: true,
    canSell: false,
    taxId: '100234567800003',
    phone: '+971 4 321 4400',
    addressLine1: 'Warehouse 14, Al Quoz Industrial Area 3',
    city: 'Dubai',
    people: [
      {
        name: 'Fatima Al Mansoori',
        email: 'fatima@alnoor.demo',
        password: 'Fatima@Demo2026',
        role: 'Owner',
      },
      {
        name: 'Rashid Khan',
        email: 'rashid@alnoor.demo',
        password: 'Rashid@Demo2026',
        role: 'Procurement Manager',
      },
      {
        name: 'Sara Thomas',
        email: 'sara@alnoor.demo',
        password: 'Sara@Demo2026!',
        role: 'Finance',
      },
      {
        name: 'Ahmed Ali',
        email: 'ahmed@alnoor.demo',
        password: 'Ahmed@Demo2026',
        role: 'Staff',
      },
    ],
  },
  {
    key: 'marina',
    name: 'Marina Bites Restaurant Group',
    slug: 'marina-bites',
    legalName: 'Marina Bites Food & Beverage LLC',
    canBuy: true,
    canSell: false,
    taxId: '100345678900003',
    phone: '+971 4 455 0912',
    addressLine1: 'Central Kitchen, Dubai Investments Park 2',
    city: 'Dubai',
    people: [
      {
        name: 'Karim Saleh',
        email: 'karim@marinabites.demo',
        password: 'Karim@Demo2026',
        role: 'Owner',
      },
      {
        name: 'Nadia Rahman',
        email: 'nadia@marinabites.demo',
        password: 'Nadia@Demo2026',
        role: 'Procurement Manager',
      },
    ],
  },
  {
    key: 'desert',
    name: 'Desert Pearl Hotels',
    slug: 'desert-pearl-hotels',
    legalName: 'Desert Pearl Hospitality PJSC',
    canBuy: true,
    canSell: false,
    taxId: '100456789000003',
    phone: '+971 2 610 7000',
    addressLine1: 'Receiving Dock B, Corniche Road West',
    city: 'Abu Dhabi',
    people: [
      {
        name: 'Hassan Al Hashimi',
        email: 'hassan@desertpearl.demo',
        password: 'Hassan@Demo2026',
        role: 'Owner',
      },
      {
        name: 'Mei Lin',
        email: 'mei@desertpearl.demo',
        password: 'MeiLin@Demo2026',
        role: 'Admin',
      },
    ],
  },
  {
    key: 'gulffresh',
    name: 'Gulf Fresh Foods Trading',
    slug: 'gulf-fresh-foods',
    legalName: 'Gulf Fresh Foods Trading LLC',
    canBuy: false,
    canSell: true,
    taxId: '100567890100003',
    phone: '+971 6 533 8120',
    addressLine1: 'Plot 22, Industrial Area 13',
    city: 'Sharjah',
    people: [
      {
        name: 'Yousef Darwish',
        email: 'yousef@gulffresh.demo',
        password: 'Yousef@Demo2026',
        role: 'Owner',
      },
      {
        name: "Anita D'Souza",
        email: 'anita@gulffresh.demo',
        password: 'Anita@Demo2026',
        role: 'Admin',
      },
      {
        name: 'Ravi Kumar',
        email: 'ravi@gulffresh.demo',
        password: 'RaviK@Demo2026',
        role: 'Warehouse',
      },
    ],
  },
  {
    key: 'emiratesdry',
    name: 'Emirates Dry Goods Co.',
    slug: 'emirates-dry-goods',
    legalName: 'Emirates Dry Goods Company LLC',
    canBuy: false,
    canSell: true,
    taxId: '100678901200003',
    phone: '+971 4 887 2300',
    addressLine1: 'Warehouse S3-07, Jebel Ali Free Zone South',
    city: 'Dubai',
    people: [
      {
        name: 'Khalid Bin Saeed',
        email: 'khalid@emiratesdry.demo',
        password: 'Khalid@Demo2026',
        role: 'Owner',
      },
      {
        name: 'Joseph Mathew',
        email: 'joseph@emiratesdry.demo',
        password: 'Joseph@Demo2026',
        role: 'Warehouse',
      },
    ],
  },
  {
    key: 'oasis',
    name: 'Oasis Hygiene Supplies',
    slug: 'oasis-hygiene',
    legalName: 'Oasis Hygiene Supplies FZE',
    canBuy: false,
    canSell: true,
    taxId: '100789012300003',
    phone: '+971 6 741 0505',
    addressLine1: 'Unit 9, Al Jurf Industrial Zone 2',
    city: 'Ajman',
    people: [
      {
        name: 'Mariam Obaid',
        email: 'mariam@oasishygiene.demo',
        password: 'Mariam@Demo2026',
        role: 'Owner',
      },
    ],
  },
  {
    key: 'alwadi',
    name: 'Al Wadi Packaging Industries',
    slug: 'al-wadi-packaging',
    legalName: 'Al Wadi Packaging Industries LLC',
    canBuy: false,
    canSell: true,
    taxId: '100890123400003',
    phone: '+971 7 244 6610',
    addressLine1: 'Al Ghail Industrial Zone, Block C',
    city: 'Ras Al Khaimah',
    people: [
      {
        name: 'Tariq Aziz',
        email: 'tariq@alwadipack.demo',
        password: 'Tariq@Demo2026',
        role: 'Owner',
      },
    ],
  },
];

const biz = (key: string): DemoBusiness => {
  const found = BUSINESSES.find((b) => b.key === key);
  if (!found) throw new Error(`unknown business ${key}`);
  return found;
};
const person = (email: string): { who: Person; business: DemoBusiness } => {
  for (const business of BUSINESSES) {
    const who = business.people.find((p) => p.email === email);
    if (who) return { who, business };
  }
  throw new Error(`unknown person ${email}`);
};

// ── What ─────────────────────────────────────────────────────────────────────

interface Offer {
  key: string;
  supplier: string;
  name: string;
  sku: string;
  category: string;
  unit: string;
  cost: number;
  stock: number;
  moq?: number;
  lead?: number;
  description?: string;
  draft?: boolean; // asked for, but Propanet has not decided yet
  id?: string; // the supplier's product, once Propanet approves the request
  requestId?: string;
}

const OFFERS: Offer[] = [
  // Gulf Fresh Foods — dairy, beverages, oils
  {
    key: 'milk',
    supplier: 'gulffresh',
    name: 'Full Cream Milk 1L x 12',
    sku: 'GF-DA-1001',
    category: 'Dairy & Eggs',
    unit: 'case',
    cost: 38,
    stock: 900,
    moq: 5,
    lead: 1,
  },
  {
    key: 'laban',
    supplier: 'gulffresh',
    name: 'Laban Up 180ml x 24',
    sku: 'GF-DA-1004',
    category: 'Dairy & Eggs',
    unit: 'case',
    cost: 26.5,
    stock: 640,
    moq: 5,
    lead: 1,
  },
  {
    key: 'yoghurt',
    supplier: 'gulffresh',
    name: 'Greek Style Yoghurt 1kg',
    sku: 'GF-DA-1010',
    category: 'Dairy & Eggs',
    unit: 'tub',
    cost: 14.75,
    stock: 420,
    lead: 1,
  },
  {
    key: 'cheddar',
    supplier: 'gulffresh',
    name: 'Mild Cheddar Block 2kg',
    sku: 'GF-DA-1022',
    category: 'Dairy & Eggs',
    unit: 'block',
    cost: 58,
    stock: 260,
    lead: 2,
  },
  {
    key: 'butter',
    supplier: 'gulffresh',
    name: 'Unsalted Butter 200g x 25',
    sku: 'GF-DA-1030',
    category: 'Dairy & Eggs',
    unit: 'case',
    cost: 210,
    stock: 120,
    lead: 2,
  },
  {
    key: 'eggs',
    supplier: 'gulffresh',
    name: 'Large White Eggs, tray of 30',
    sku: 'GF-DA-1040',
    category: 'Dairy & Eggs',
    unit: 'tray',
    cost: 16.5,
    stock: 1500,
    moq: 10,
    lead: 1,
  },
  {
    key: 'oj',
    supplier: 'gulffresh',
    name: 'Orange Juice NFC 1L x 12',
    sku: 'GF-BV-2001',
    category: 'Beverages',
    unit: 'case',
    cost: 54,
    stock: 380,
    lead: 2,
  },
  {
    key: 'water-gf',
    supplier: 'gulffresh',
    name: 'Mineral Water 500ml x 24',
    sku: 'GF-BV-2010',
    category: 'Beverages',
    unit: 'case',
    cost: 11.5,
    stock: 2400,
    moq: 20,
    lead: 1,
  },
  {
    key: 'sunoil-gf',
    supplier: 'gulffresh',
    name: 'Sunflower Oil 5L',
    sku: 'GF-OL-3001',
    category: 'Cooking Oils',
    unit: 'tin',
    cost: 32,
    stock: 700,
    lead: 2,
  },
  {
    key: 'olive',
    supplier: 'gulffresh',
    name: 'Extra Virgin Olive Oil 1L x 6',
    sku: 'GF-OL-3010',
    category: 'Cooking Oils',
    unit: 'case',
    cost: 165,
    stock: 140,
    lead: 3,
  },
  {
    key: 'camel',
    supplier: 'gulffresh',
    name: 'Fresh Camel Milk 500ml x 12',
    sku: 'GF-DA-1099',
    category: 'Dairy & Eggs',
    unit: 'case',
    cost: 72,
    stock: 0,
    draft: true,
  },

  // Emirates Dry Goods — rice, flour, sugar, canned, spices
  {
    key: 'basmati',
    supplier: 'emiratesdry',
    name: '1121 Basmati Sella Rice 39kg',
    sku: 'EDG-RG-110',
    category: 'Rice & Grains',
    unit: 'bag',
    cost: 185,
    stock: 1200,
    moq: 2,
    lead: 2,
    description: 'Extra-long grain, aged 12 months.',
  },
  {
    key: 'jasmine',
    supplier: 'emiratesdry',
    name: 'Thai Jasmine Rice 25kg',
    sku: 'EDG-RG-120',
    category: 'Rice & Grains',
    unit: 'bag',
    cost: 120,
    stock: 600,
    lead: 2,
  },
  {
    key: 'flour',
    supplier: 'emiratesdry',
    name: 'All Purpose Flour No.1 50kg',
    sku: 'EDG-RG-210',
    category: 'Rice & Grains',
    unit: 'bag',
    cost: 98,
    stock: 800,
    lead: 2,
  },
  {
    key: 'lentils',
    supplier: 'emiratesdry',
    name: 'Red Split Lentils 25kg',
    sku: 'EDG-RG-310',
    category: 'Rice & Grains',
    unit: 'bag',
    cost: 112,
    stock: 450,
    lead: 2,
  },
  {
    key: 'sugar',
    supplier: 'emiratesdry',
    name: 'Fine White Sugar 50kg',
    sku: 'EDG-BK-410',
    category: 'Baking & Sugar',
    unit: 'bag',
    cost: 145,
    stock: 500,
    lead: 2,
  },
  {
    key: 'tomato',
    supplier: 'emiratesdry',
    name: 'Tomato Paste 800g x 12',
    sku: 'EDG-CN-510',
    category: 'Canned & Jarred',
    unit: 'case',
    cost: 48,
    stock: 900,
    lead: 2,
  },
  {
    key: 'chickpea',
    supplier: 'emiratesdry',
    name: 'Chickpeas in Brine 400g x 24',
    sku: 'EDG-CN-520',
    category: 'Canned & Jarred',
    unit: 'case',
    cost: 52,
    stock: 700,
    lead: 2,
  },
  {
    key: 'tuna',
    supplier: 'emiratesdry',
    name: 'Tuna Chunks in Sunflower Oil 185g x 48',
    sku: 'EDG-CN-530',
    category: 'Canned & Jarred',
    unit: 'case',
    cost: 210,
    stock: 240,
    lead: 3,
  },
  {
    key: 'pepper',
    supplier: 'emiratesdry',
    name: 'Black Pepper Ground 1kg',
    sku: 'EDG-SP-610',
    category: 'Spices & Seasoning',
    unit: 'bag',
    cost: 42,
    stock: 300,
    lead: 2,
  },
  {
    key: 'cumin',
    supplier: 'emiratesdry',
    name: 'Cumin Powder 1kg',
    sku: 'EDG-SP-620',
    category: 'Spices & Seasoning',
    unit: 'bag',
    cost: 36,
    stock: 300,
    lead: 2,
  },
  {
    key: 'sunoil-edg',
    supplier: 'emiratesdry',
    name: 'Sunflower Cooking Oil 5 Litre Tin',
    sku: 'EDG-OL-710',
    category: 'Cooking Oils',
    unit: 'tin',
    cost: 30.5,
    stock: 400,
    lead: 3,
  },
  {
    key: 'water-edg',
    supplier: 'emiratesdry',
    name: 'Drinking Water 0.5L (24 pack)',
    sku: 'EDG-BV-810',
    category: 'Beverages',
    unit: 'case',
    cost: 12,
    stock: 3000,
    moq: 20,
    lead: 2,
  },

  // Oasis Hygiene — cleaning and hygiene
  {
    key: 'cleaner',
    supplier: 'oasis',
    name: 'Multi-Surface Cleaner 5L',
    sku: 'OHS-CL-01',
    category: 'Cleaning & Hygiene',
    unit: 'can',
    cost: 22,
    stock: 600,
    lead: 2,
  },
  {
    key: 'dish',
    supplier: 'oasis',
    name: 'Dishwashing Liquid Lemon 5L',
    sku: 'OHS-CL-02',
    category: 'Cleaning & Hygiene',
    unit: 'can',
    cost: 18.5,
    stock: 700,
    lead: 2,
  },
  {
    key: 'handsoap',
    supplier: 'oasis',
    name: 'Antibacterial Hand Soap Refill 5L',
    sku: 'OHS-CL-03',
    category: 'Cleaning & Hygiene',
    unit: 'can',
    cost: 24,
    stock: 500,
    lead: 2,
  },
  {
    key: 'wipes',
    supplier: 'oasis',
    name: 'Disinfectant Wipes, pack of 100',
    sku: 'OHS-CL-04',
    category: 'Cleaning & Hygiene',
    unit: 'pack',
    cost: 9.75,
    stock: 1600,
    moq: 12,
    lead: 2,
  },
  {
    key: 'degreaser',
    supplier: 'oasis',
    name: 'Kitchen Floor Degreaser 20L',
    sku: 'OHS-CL-05',
    category: 'Cleaning & Hygiene',
    unit: 'drum',
    cost: 85,
    stock: 150,
    lead: 3,
  },
  {
    key: 'gloves-oasis',
    supplier: 'oasis',
    name: 'Nitrile Gloves Blue, Medium, box of 100',
    sku: 'OHS-PP-10',
    category: 'Cleaning & Hygiene',
    unit: 'box',
    cost: 16,
    stock: 2000,
    moq: 10,
    lead: 2,
  },
  {
    key: 'binbags-oasis',
    supplier: 'oasis',
    name: 'Heavy Duty Garbage Bags 120L, roll of 50',
    sku: 'OHS-PP-20',
    category: 'Cleaning & Hygiene',
    unit: 'roll',
    cost: 21,
    stock: 900,
    lead: 2,
  },

  // Al Wadi Packaging — packaging, disposables, paper
  {
    key: 'kraftbag',
    supplier: 'alwadi',
    name: 'Kraft Paper Carry Bag Medium, carton of 500',
    sku: 'AWP-PK-100',
    category: 'Packaging & Disposables',
    unit: 'carton',
    cost: 95,
    stock: 300,
    lead: 4,
  },
  {
    key: 'foil',
    supplier: 'alwadi',
    name: 'Aluminium Container 83190 with Lid, carton of 500',
    sku: 'AWP-PK-110',
    category: 'Packaging & Disposables',
    unit: 'carton',
    cost: 145,
    stock: 260,
    lead: 4,
  },
  {
    key: 'cling',
    supplier: 'alwadi',
    name: 'Cling Film 45cm x 300m',
    sku: 'AWP-PK-120',
    category: 'Packaging & Disposables',
    unit: 'roll',
    cost: 28,
    stock: 800,
    lead: 3,
  },
  {
    key: 'cups',
    supplier: 'alwadi',
    name: 'Paper Cup 8oz Double Wall, carton of 1000',
    sku: 'AWP-PK-130',
    category: 'Packaging & Disposables',
    unit: 'carton',
    cost: 110,
    stock: 220,
    lead: 4,
  },
  {
    key: 'takeaway',
    supplier: 'alwadi',
    name: 'Kraft Takeaway Box 1000ml, carton of 300',
    sku: 'AWP-PK-140',
    category: 'Packaging & Disposables',
    unit: 'carton',
    cost: 165,
    stock: 180,
    lead: 5,
  },
  {
    key: 'napkins',
    supplier: 'alwadi',
    name: 'Dinner Napkins 2-Ply 40x40, carton of 2000',
    sku: 'AWP-PG-200',
    category: 'Paper Goods',
    unit: 'carton',
    cost: 75,
    stock: 400,
    lead: 3,
  },
  {
    key: 'kitchenroll',
    supplier: 'alwadi',
    name: 'Jumbo Kitchen Roll, pack of 6',
    sku: 'AWP-PG-210',
    category: 'Paper Goods',
    unit: 'pack',
    cost: 42,
    stock: 650,
    lead: 3,
  },
  {
    key: 'binbags-awp',
    supplier: 'alwadi',
    name: 'Garbage Bag 120 Litre Black (50 bags)',
    sku: 'AWP-PK-150',
    category: 'Packaging & Disposables',
    unit: 'roll',
    cost: 19.5,
    stock: 1100,
    lead: 3,
  },
  {
    key: 'gloves-awp',
    supplier: 'alwadi',
    name: 'Disposable Nitrile Gloves M (100)',
    sku: 'AWP-PP-160',
    category: 'Packaging & Disposables',
    unit: 'box',
    cost: 17,
    stock: 1400,
    lead: 3,
  },
  // Offered to Propanet but not yet in its catalogue: waits on the staff desk.
  {
    key: 'bagasse',
    supplier: 'alwadi',
    name: 'Bagasse Plate 10 inch, carton of 500',
    sku: 'AWP-PK-170',
    category: 'Packaging & Disposables',
    unit: 'carton',
    cost: 88,
    stock: 300,
    lead: 5,
  },
];
const offer = (key: string): Offer => {
  const found = OFFERS.find((o) => o.key === key);
  if (!found) throw new Error(`unknown offer ${key}`);
  return found;
};

type Pricing = {
  method: 'MANUAL' | 'MARKUP_PERCENT' | 'MARGIN_PERCENT' | 'FIXED_MARKUP';
  value: number;
};

interface CatalogueItem {
  key: string;
  name: string;
  category: string;
  unit: string;
  description: string;
  offers: string[]; // the first is the preferred source
  pricing: Pricing;
  draft?: boolean;
  id?: string;
  sku?: string;
}

const M = (value: number): Pricing => ({ method: 'MARKUP_PERCENT', value });
const G = (value: number): Pricing => ({ method: 'MARGIN_PERCENT', value });
const F = (value: number): Pricing => ({ method: 'FIXED_MARKUP', value });
const P = (value: number): Pricing => ({ method: 'MANUAL', value });

const CATALOGUE: CatalogueItem[] = [
  {
    key: 'milk',
    name: 'Full Cream Fresh Milk 1L, case of 12',
    category: 'Dairy & Eggs',
    unit: 'case',
    offers: ['milk'],
    pricing: M(14),
    description: 'Pasteurised full cream milk. Keep refrigerated at 2-5°C.',
  },
  {
    key: 'laban',
    name: 'Laban Drink 180ml, case of 24',
    category: 'Dairy & Eggs',
    unit: 'case',
    offers: ['laban'],
    pricing: M(15),
    description: 'Single-serve cultured milk drink.',
  },
  {
    key: 'yoghurt',
    name: 'Greek Style Yoghurt 1kg',
    category: 'Dairy & Eggs',
    unit: 'tub',
    offers: ['yoghurt'],
    pricing: F(3.25),
    description: 'Thick strained yoghurt for kitchens and breakfast buffets.',
  },
  {
    key: 'cheddar',
    name: 'Mild Cheddar Cheese Block 2kg',
    category: 'Dairy & Eggs',
    unit: 'block',
    offers: ['cheddar'],
    pricing: G(18),
    description: 'Mild white cheddar, vacuum packed.',
  },
  {
    key: 'butter',
    name: 'Unsalted Butter 200g, case of 25',
    category: 'Dairy & Eggs',
    unit: 'case',
    offers: ['butter'],
    pricing: M(12),
    description: '82% fat unsalted butter.',
  },
  {
    key: 'eggs',
    name: 'Large White Eggs, tray of 30',
    category: 'Dairy & Eggs',
    unit: 'tray',
    offers: ['eggs'],
    pricing: P(19.95),
    description: 'Grade A large eggs, UAE farm.',
  },
  {
    key: 'oj',
    name: 'Orange Juice, Not From Concentrate 1L, case of 12',
    category: 'Beverages',
    unit: 'case',
    offers: ['oj'],
    pricing: M(16),
    description: '100% squeezed orange juice, chilled.',
  },
  {
    key: 'water',
    name: 'Mineral Water 500ml, case of 24',
    category: 'Beverages',
    unit: 'case',
    offers: ['water-gf', 'water-edg'],
    pricing: P(14.5),
    description: 'Natural mineral water, low sodium.',
  },
  {
    key: 'sunoil',
    name: 'Sunflower Cooking Oil 5L',
    category: 'Cooking Oils',
    unit: 'tin',
    offers: ['sunoil-edg', 'sunoil-gf'],
    pricing: M(18),
    description: 'Refined sunflower oil for frying and cooking.',
  },
  {
    key: 'olive',
    name: 'Extra Virgin Olive Oil 1L, case of 6',
    category: 'Cooking Oils',
    unit: 'case',
    offers: ['olive'],
    pricing: G(15),
    description: 'Cold pressed, Spanish origin.',
  },
  {
    key: 'basmati',
    name: '1121 Basmati Sella Rice 39kg',
    category: 'Rice & Grains',
    unit: 'bag',
    offers: ['basmati'],
    pricing: M(10),
    description: 'Extra-long grain parboiled basmati, aged 12 months.',
  },
  {
    key: 'jasmine',
    name: 'Thai Hom Mali Jasmine Rice 25kg',
    category: 'Rice & Grains',
    unit: 'bag',
    offers: ['jasmine'],
    pricing: M(12),
    description: 'Fragrant long grain rice.',
  },
  {
    key: 'flour',
    name: 'All Purpose Flour 50kg',
    category: 'Rice & Grains',
    unit: 'bag',
    offers: ['flour'],
    pricing: F(14),
    description: 'No.1 patent flour for bakery and kitchen.',
  },
  {
    key: 'lentils',
    name: 'Red Split Lentils 25kg',
    category: 'Rice & Grains',
    unit: 'bag',
    offers: ['lentils'],
    pricing: M(12),
    description: 'Cleaned and sorted masoor dal.',
  },
  {
    key: 'sugar',
    name: 'Fine White Sugar 50kg',
    category: 'Baking & Sugar',
    unit: 'bag',
    offers: ['sugar'],
    pricing: M(9),
    description: 'Refined granulated sugar.',
  },
  {
    key: 'tomato',
    name: 'Tomato Paste 800g, case of 12',
    category: 'Canned & Jarred',
    unit: 'case',
    offers: ['tomato'],
    pricing: M(15),
    description: '28-30% double concentrated tomato paste.',
  },
  {
    key: 'chickpea',
    name: 'Chickpeas in Brine 400g, case of 24',
    category: 'Canned & Jarred',
    unit: 'case',
    offers: ['chickpea'],
    pricing: M(15),
    description: 'Ready to use, drained weight 240g.',
  },
  {
    key: 'tuna',
    name: 'Tuna Chunks in Sunflower Oil 185g, case of 48',
    category: 'Canned & Jarred',
    unit: 'case',
    offers: ['tuna'],
    pricing: G(16),
    description: 'Skipjack tuna, dolphin safe.',
  },
  {
    key: 'pepper',
    name: 'Ground Black Pepper 1kg',
    category: 'Spices & Seasoning',
    unit: 'bag',
    offers: ['pepper'],
    pricing: M(20),
    description: 'Fine ground Malabar black pepper.',
  },
  {
    key: 'cumin',
    name: 'Cumin Powder 1kg',
    category: 'Spices & Seasoning',
    unit: 'bag',
    offers: ['cumin'],
    pricing: M(20),
    description: 'Roasted ground cumin.',
  },
  {
    key: 'cleaner',
    name: 'Multi-Surface Cleaner 5L',
    category: 'Cleaning & Hygiene',
    unit: 'can',
    offers: ['cleaner'],
    pricing: M(25),
    description: 'Neutral pH cleaner for all hard surfaces.',
  },
  {
    key: 'dish',
    name: 'Dishwashing Liquid 5L',
    category: 'Cleaning & Hygiene',
    unit: 'can',
    offers: ['dish'],
    pricing: M(25),
    description: 'Concentrated lemon dishwashing liquid.',
  },
  {
    key: 'handsoap',
    name: 'Antibacterial Hand Soap 5L Refill',
    category: 'Cleaning & Hygiene',
    unit: 'can',
    offers: ['handsoap'],
    pricing: M(25),
    description: 'Gentle liquid hand soap, dermatologically tested.',
  },
  {
    key: 'wipes',
    name: 'Disinfectant Surface Wipes, pack of 100',
    category: 'Cleaning & Hygiene',
    unit: 'pack',
    offers: ['wipes'],
    pricing: P(12.75),
    description: 'Kills 99.9% of germs, food-contact safe.',
  },
  {
    key: 'degreaser',
    name: 'Kitchen Floor Degreaser 20L',
    category: 'Cleaning & Hygiene',
    unit: 'drum',
    offers: ['degreaser'],
    pricing: G(20),
    description: 'Heavy duty degreaser for commercial kitchens.',
  },
  {
    key: 'gloves',
    name: 'Nitrile Gloves Medium, box of 100',
    category: 'Cleaning & Hygiene',
    unit: 'box',
    offers: ['gloves-oasis', 'gloves-awp'],
    pricing: M(22),
    description: 'Powder-free, food safe, blue.',
  },
  {
    key: 'binbags',
    name: 'Garbage Bags 120L Heavy Duty, roll of 50',
    category: 'Cleaning & Hygiene',
    unit: 'roll',
    offers: ['binbags-awp', 'binbags-oasis'],
    pricing: M(24),
    description: 'Black, 50 micron.',
  },
  {
    key: 'kraftbag',
    name: 'Kraft Carry Bag Medium, carton of 500',
    category: 'Packaging & Disposables',
    unit: 'carton',
    offers: ['kraftbag'],
    pricing: M(18),
    description: 'Twisted paper handle, 26x14x32cm.',
  },
  {
    key: 'foil',
    name: 'Aluminium Container 83190 with Lid, carton of 500',
    category: 'Packaging & Disposables',
    unit: 'carton',
    offers: ['foil'],
    pricing: M(16),
    description: 'Takeaway foil container, 1500ml.',
  },
  {
    key: 'cling',
    name: 'Cling Film Roll 45cm x 300m',
    category: 'Packaging & Disposables',
    unit: 'roll',
    offers: ['cling'],
    pricing: F(6),
    description: 'Food grade PVC cling film with cutter box.',
  },
  {
    key: 'cups',
    name: 'Double Wall Paper Cup 8oz, carton of 1000',
    category: 'Packaging & Disposables',
    unit: 'carton',
    offers: ['cups'],
    pricing: M(20),
    description: 'For hot drinks, lids sold separately.',
  },
  {
    key: 'takeaway',
    name: 'Kraft Takeaway Box 1000ml, carton of 300',
    category: 'Packaging & Disposables',
    unit: 'carton',
    offers: ['takeaway'],
    pricing: M(18),
    description: 'Grease resistant, microwave safe.',
  },
  {
    key: 'napkins',
    name: 'Dinner Napkins 2-Ply, carton of 2000',
    category: 'Paper Goods',
    unit: 'carton',
    offers: ['napkins'],
    pricing: M(22),
    description: 'White, 40x40cm.',
  },
  {
    key: 'kitchenroll',
    name: 'Jumbo Kitchen Roll, pack of 6',
    category: 'Paper Goods',
    unit: 'pack',
    offers: ['kitchenroll'],
    pricing: M(22),
    description: 'Highly absorbent 2-ply.',
  },
  // In Propanet's catalogue but not yet live: staff are still setting the price.
  {
    key: 'butter-draft',
    name: 'Salted Butter 200g, case of 25',
    category: 'Dairy & Eggs',
    unit: 'case',
    offers: [],
    pricing: P(259),
    description: 'Coming soon.',
    draft: true,
  },
];
const cat = (key: string): CatalogueItem => {
  const found = CATALOGUE.find((c) => c.key === key);
  if (!found) throw new Error(`unknown catalogue item ${key}`);
  return found;
};

// ── HTTP ─────────────────────────────────────────────────────────────────────

let baseUrl = '';

class ApiError extends Error {}

async function api<T = any>(
  method: string,
  url: string,
  token: string | null,
  body?: unknown,
): Promise<T> {
  const res = await fetch(baseUrl + url, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : undefined;
  if (!res.ok) {
    throw new ApiError(`${method} ${url} → ${res.status}: ${text}`);
  }
  return json as T;
}

const tokens = new Map<string, string>();

async function staffToken(email: string): Promise<string> {
  const cached = tokens.get(email);
  if (cached) return cached;
  const who = STAFF.find((s) => s.email === email)!;
  const res = await api('POST', '/platform/v1/auth/login', null, {
    email,
    password: who.password,
  });
  tokens.set(email, res.accessToken);
  return res.accessToken;
}

/** Sign in as the SPA does: login → memberships → exchange for a tenant token. */
async function tenantToken(email: string): Promise<string> {
  const cached = tokens.get(email);
  if (cached) return cached;
  const { who, business } = person(email);
  const login = await api('POST', '/auth/login', null, {
    email,
    password: who.password,
  });
  await api('GET', '/auth/memberships', login.identityToken);
  const exchanged = await api('POST', '/auth/token', login.identityToken, {
    businessId: business.id,
  });
  tokens.set(email, exchanged.accessToken);
  return exchanged.accessToken;
}

const admin = () => staffToken(`admin@${STAFF_DOMAIN}`);
const ops = () => staffToken(`ops@${STAFF_DOMAIN}`);
const finance = () => staffToken(`finance@${STAFF_DOMAIN}`);
const support = () => staffToken(`support@${STAFF_DOMAIN}`);
const ownerOf = (key: string) => tenantToken(biz(key).people[0].email);

// ── Time ─────────────────────────────────────────────────────────────────────
//
// Every scenario runs inside a window of real time and names when it "really"
// happened. At the end each timestamp written inside a window is mapped linearly
// onto that scenario's past, so step order and spacing survive.

interface TimeWindow {
  label: string;
  from: number; // epoch seconds, real
  to: number;
  target: number; // epoch seconds, start of the pretend time
  spanHours: number;
}

const windows: TimeWindow[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DUBAI_OFFSET_H = 4;

/** `days` days ago at `hour`:minute Dubai time (UTC+4). */
function daysAgo(days: number, hour = 9, minute = 0): number {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - days);
  d.setUTCHours(hour - DUBAI_OFFSET_H, minute, 0, 0);
  return d.getTime() / 1000;
}
const hoursAgo = (h: number) => Date.now() / 1000 - h * 3600;

async function at<T>(
  label: string,
  target: number,
  spanHours: number,
  fn: () => Promise<T>,
): Promise<T> {
  await sleep(1500);
  const from = Date.now() / 1000;
  const result = await fn();
  const to = Date.now() / 1000;
  windows.push({ label, from, to, target, spanHours });
  console.log(`  · ${label}`);
  return result;
}

// ── Trade helpers ────────────────────────────────────────────────────────────

interface BuyerOrder {
  id: string;
  reference: string;
  lines: { sku: string; name: string }[];
}

async function checkout(
  email: string,
  items: [string, number][],
  note?: string,
): Promise<BuyerOrder[]> {
  const token = await tenantToken(email);
  for (const [key, quantity] of items) {
    await api('PUT', `/api/v1/procurement/cart/items/${cat(key).id}`, token, {
      quantity,
    });
  }
  const res = await api(
    'POST',
    '/api/v1/orders/checkout',
    token,
    note ? { note } : {},
  );
  return res.orders as BuyerOrder[];
}

/** The demo key of a supplier business, from its id. */
function supplierKeyOf(businessId: string): string {
  const key = BUSINESSES.find((b) => biz(b.key).id === businessId)?.key;
  if (!key) throw new Error(`unknown supplier ${businessId}`);
  return key;
}

interface StaffShare {
  id: string;
  status: string;
  state: string;
  plannedUnitCost: number | null;
  supplier: { id: string };
}
interface StaffLine {
  id: string;
  quantity: number;
  sourcing: {
    shares: StaffShare[];
    offers: { offerId: string; supplier: { id: string } | null }[];
  };
}

/**
 * Checkout already sent each order's purchase orders, cheapest offers first. Given a
 * supplier, move every line to that supplier's offer the way staff re-source an order
 * (a line already wholly with it is left alone); the new purchase orders go out at
 * once. Returns the order's purchase orders still awaiting their supplier.
 */
async function route(orderId: string, supplierKey?: string) {
  const token = await ops();
  if (supplierKey) {
    const supplierId = biz(supplierKey).id;
    const detail = await api('GET', `/platform/v1/orders/${orderId}`, token);
    for (const line of detail.lines as StaffLine[]) {
      const shares = line.sourcing.shares;
      const already =
        shares.length > 0 &&
        shares.every(
          (share) =>
            share.supplier.id === supplierId &&
            (share.state === 'issued' || share.state === 'locked'),
        );
      if (already) continue;
      const own = line.sourcing.offers.find(
        (o) => o.supplier?.id === supplierId,
      );
      if (!own)
        throw new Error(`${supplierKey} has no offer for a line of ${orderId}`);
      await api(
        'PUT',
        `/platform/v1/orders/${orderId}/lines/${line.id}/sourcing`,
        token,
        {
          shares: [{ offerId: own.offerId, quantity: line.quantity }],
        },
      );
    }
  }
  const detail = await api('GET', `/platform/v1/orders/${orderId}`, token);
  return (
    detail.purchaseOrders as {
      id: string;
      status: string;
      businessId: string;
    }[]
  )
    .filter((po) => po.status === 'ISSUED')
    .map((po) => ({ poId: po.id, supplier: supplierKeyOf(po.businessId) }));
}

const FULFIL = [
  'CONFIRMED',
  'PACKED',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
] as const;
type Step = (typeof FULFIL)[number];

const CARRIERS = [
  'Aramex Freight',
  'Own fleet',
  'Transworld Logistics',
  'Emirates Post Cargo',
];

async function fulfil(poId: string, supplierKey: string, upTo: Step) {
  const supplier = biz(supplierKey);
  // The warehouse moves the goods when there is one; otherwise the owner does.
  const mover =
    supplier.people.find((p) => p.role === 'Warehouse') ?? supplier.people[0];
  const token = await tenantToken(mover.email);
  for (const status of FULFIL) {
    if (status === 'OUT_FOR_DELIVERY') {
      await api('PUT', `/api/v1/purchase-orders/${poId}/fulfilment`, token, {
        carrier: CARRIERS[Math.floor(Math.random() * CARRIERS.length)],
        trackingRef: `TRK-${Math.floor(100000 + Math.random() * 899999)}`,
        pickingNote: 'Picked and shrink-wrapped on one pallet.',
      });
    }
    await api('PATCH', `/api/v1/purchase-orders/${poId}/status`, token, {
      status,
    });
    if (status === upTo) return;
  }
}

async function invoice(orderId: string): Promise<string> {
  const res = await api('POST', '/platform/v1/invoices', await finance(), {
    orderId,
  });
  return res.id;
}

let paymentSeq = 4100;
async function payInvoice(invoiceId: string, amount: 'all' | 'part') {
  const token = await finance();
  const inv = await api('GET', `/platform/v1/invoices/${invoiceId}`, token);
  const balance: number = inv.balance ?? inv.total;
  const value = amount === 'all' ? balance : Math.round(balance * 40) / 100;
  await api('POST', `/platform/v1/invoices/${invoiceId}/payments`, token, {
    amount: value,
    reference: `FT-26${paymentSeq++}`,
  });
}

async function payableFor(poId: string, supplierKey: string) {
  const list = await api(
    'GET',
    '/api/v1/payables?limit=100',
    await ownerOf(supplierKey),
  );
  const payable = (
    list.data as { id: string; purchaseOrderId: string; balance: number }[]
  ).find((p) => p.purchaseOrderId === poId);
  if (!payable) throw new Error(`no payable for purchase order ${poId}`);
  return payable;
}

let wireSeq = 7700;
async function settlePayable(
  poId: string,
  supplierKey: string,
  mode: 'paid' | 'booked' | 'partial',
) {
  const payable = await payableFor(poId, supplierKey);
  const token = await finance();
  await api('PATCH', `/platform/v1/payables/${payable.id}`, token, {
    supplierInvoiceRef: `${biz(supplierKey).slug.split('-')[0].toUpperCase()}-INV-${3000 + wireSeq}`,
  });
  if (mode === 'booked') return;
  const amount =
    mode === 'paid' ? payable.balance : Math.round(payable.balance * 50) / 100;
  await api('POST', `/platform/v1/payables/${payable.id}/payments`, token, {
    amount,
    reference: `WIRE-${wireSeq++}`,
  });
}

// ── Out-of-band steps (owner role) ───────────────────────────────────────────

function ownerClient(): Client {
  const connectionString = process.env.MIGRATE_DATABASE_URL;
  if (!connectionString) throw new Error('MIGRATE_DATABASE_URL is not set');
  return new Client({ connectionString });
}

// Rows the demo writes. Reference data (permissions, role templates, platform
// roles) and staff accounts that are not the demo's own are kept.
const DEMO_TABLES = [
  'audit_log',
  'pending_work',
  'supplier_payments',
  'supplier_payables',
  'invoice_payments',
  'invoices',
  'purchase_order_events',
  'purchase_order_lines',
  'purchase_orders',
  'order_buyer_notes',
  'order_events',
  'order_lines',
  'orders',
  'buyer_quote_line_sources',
  'buyer_quote_sources',
  'buyer_quote_lines',
  'buyer_quotes',
  'quotation_lines',
  'quotations',
  'rfq_invitations',
  'rfq_lines',
  'rfqs',
  'cart_items',
  'procurement_list_items',
  'catalog_product_sourcing',
  'products',
  'catalog_products',
  'support_access_grants',
  'access_requests',
  'sessions',
  'membership_roles',
  'memberships',
  'users',
  'businesses',
];

async function resetDemo(db: Client) {
  console.log(`Resetting demo data in ${db.database} …`);
  await db.query('BEGIN');
  // FK triggers off for the wipe, so rows go in any order (owner is a superuser).
  await db.query(`SET LOCAL session_replication_role = replica`);
  await db.query(`DELETE FROM role_permissions WHERE business_id IS NOT NULL`);
  await db.query(`DELETE FROM roles WHERE business_id IS NOT NULL`);
  for (const table of DEMO_TABLES) await db.query(`DELETE FROM "${table}"`);
  await db.query(
    `DELETE FROM employee_roles WHERE employee_id IN (SELECT id FROM employees WHERE email LIKE $1)`,
    [`%@${STAFF_DOMAIN}`],
  );
  await db.query(`DELETE FROM employees WHERE email LIKE $1`, [
    `%@${STAFF_DOMAIN}`,
  ]);
  const seqs = await db.query(
    `SELECT sequencename FROM pg_sequences WHERE schemaname = 'public'`,
  );
  for (const row of seqs.rows)
    await db.query(`ALTER SEQUENCE "${row.sequencename}" RESTART WITH 1`);
  await db.query('COMMIT');
}

async function assertEmpty(db: Client) {
  const { rows } = await db.query(
    `SELECT (SELECT count(*) FROM businesses)::int AS businesses,
            (SELECT count(*) FROM employees WHERE email LIKE $1)::int AS staff`,
    [`%@${STAFF_DOMAIN}`],
  );
  if (rows[0].businesses > 0 || rows[0].staff > 0) {
    throw new Error(
      `${db.database} already has ${rows[0].businesses} business(es) and ${rows[0].staff} demo staff. ` +
        'Run `yarn demo:seed --reset` to wipe the previous demo and seed again.',
    );
  }
}

/** The first Platform Admin, made as `yarn staff:create` makes one. */
async function bootstrapAdmin(db: Client) {
  const first = STAFF[0];
  const role = await db.query(`SELECT id FROM platform_roles WHERE name = $1`, [
    first.role,
  ]);
  if (!role.rows[0])
    throw new Error('Platform roles missing — run `yarn db:seed` first.');
  const hash = await bcrypt.hash(first.password, 10);
  const emp = await db.query(
    `INSERT INTO employees (id, email, password, status, "createdAt")
     VALUES ('demo_' || md5(random()::text), $1, $2, 'ACTIVE', now() at time zone 'utc')
     RETURNING id`,
    [first.email, hash],
  );
  await db.query(
    `INSERT INTO employee_roles (employee_id, role_id) VALUES ($1, $2)`,
    [emp.rows[0].id, role.rows[0].id],
  );
}

/** Move every timestamp written inside a window onto that window's past. */
async function backdate(db: Client) {
  const { rows } = await db.query(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND data_type LIKE 'timestamp%'
        AND table_name NOT IN ('_prisma_migrations', 'sessions')`,
  );
  const PAD = 0.6;
  const cases = windows
    .filter((w) => w.target < w.from - 60) // "now" scenarios stay where they are
    .map((w) => {
      const a = w.from - PAD;
      const b = w.to + PAD;
      const k = (w.spanHours * 3600) / (b - a);
      return {
        a,
        b,
        sql: `WHEN e BETWEEN ${a} AND ${b} THEN ${w.target} + (e - ${a}) * ${k}`,
      };
    });
  if (cases.length === 0) return;
  const lo = Math.min(...cases.map((c) => c.a));
  const hi = Math.max(...cases.map((c) => c.b));
  const mapping = `CASE ${cases.map((c) => c.sql).join(' ')} ELSE e END`;

  await db.query('BEGIN');
  for (const { table_name: t, column_name: c } of rows) {
    await db.query(
      `UPDATE "${t}" SET "${c}" = to_timestamp(m.v) AT TIME ZONE 'UTC'
         FROM (SELECT ctid AS row_id, (SELECT ${mapping} FROM (SELECT extract(epoch FROM "${c}")::float8 AS e) x) AS v
                 FROM "${t}" WHERE extract(epoch FROM "${c}") BETWEEN ${lo} AND ${hi}) m
        WHERE "${t}".ctid = m.row_id`,
    );
  }
  // Dates that are promises rather than events follow the events they belong to.
  await db.query(
    `UPDATE invoices SET due_date = issued_at + interval '30 days' WHERE issued_at IS NOT NULL`,
  );
  await db.query(
    `UPDATE supplier_payables SET due_date = "createdAt" + interval '45 days'`,
  );
  await db.query(
    `UPDATE buyer_quotes SET valid_until = sent_at + interval '14 days' WHERE sent_at IS NOT NULL`,
  );
  await db.query(
    `UPDATE quotations SET valid_until = submitted_at + interval '21 days' WHERE submitted_at IS NOT NULL`,
  );
  await db.query(
    `UPDATE rfqs SET closes_at = "createdAt" + interval '10 days' WHERE closes_at IS NOT NULL`,
  );
  await db.query(
    `UPDATE rfqs SET needed_by = "createdAt" + interval '21 days' WHERE needed_by IS NOT NULL`,
  );
  await db.query(
    `UPDATE orders SET expected_delivery_at = placed_at + interval '3 days' WHERE expected_delivery_at IS NOT NULL`,
  );
  await db.query('COMMIT');
}

// ── The demo ─────────────────────────────────────────────────────────────────

async function onboard() {
  const adminToken = await admin();
  for (const s of STAFF.slice(1)) {
    await api('POST', '/platform/v1/employees', adminToken, {
      email: s.email,
      roleName: s.role,
      password: s.password,
    });
  }
  const opsToken = await ops();
  for (const b of BUSINESSES) {
    const [owner, ...rest] = b.people;
    const res = await api('POST', '/platform/v1/businesses', opsToken, {
      name: b.name,
      slug: b.slug,
      legalName: b.legalName,
      canBuy: b.canBuy,
      canSell: b.canSell,
      taxId: b.taxId,
      contactEmail: owner.email,
      contactPhone: b.phone,
      addressLine1: b.addressLine1,
      city: b.city,
      country: 'United Arab Emirates',
      owner: { email: owner.email, name: owner.name, password: owner.password },
    });
    b.id = res.business.id;
    for (const p of rest) {
      await api('POST', `/platform/v1/businesses/${b.id}/users`, opsToken, {
        email: p.email,
        name: p.name,
        roleName: p.role,
        password: p.password,
      });
    }
  }
}

/**
 * Every supplier asks Propanet for the products it can supply. Suppliers do not
 * create products: the requests in a catalogue entry are approved in buildCatalogue,
 * and the rest (`draft`, or in no entry) stay in Propanet's queue for the demo.
 */
async function supplierOffers() {
  for (const o of OFFERS) {
    const token = await ownerOf(o.supplier);
    const created = await api('POST', '/api/v1/product-requests', token, {
      name: o.name,
      sku: o.sku,
      category: o.category,
      unit: o.unit,
      price: o.cost,
      stock: o.stock,
      ...(o.moq ? { minOrderQuantity: o.moq } : {}),
      ...(o.lead !== undefined ? { leadTimeDays: o.lead } : {}),
      ...(o.description ? { description: o.description } : {}),
    });
    o.requestId = created.id;
  }
}

/**
 * Propanet's catalogue, built the way staff build it: the first supplier's request
 * creates the product, and every other supplier of it is added to that product.
 */
async function buildCatalogue() {
  const token = await ops();
  for (const c of CATALOGUE) {
    const [first, ...others] = c.offers;
    if (!first) {
      // A product Propanet lists ahead of any supplier (a coming-soon draft).
      const created = await api('POST', '/platform/v1/catalog', token, {
        name: c.name,
        category: c.category,
        unit: c.unit,
        description: c.description,
        pricing: c.pricing,
        status: c.draft ? 'DRAFT' : 'ACTIVE',
      });
      c.id = created.id;
      c.sku = created.sku;
      continue;
    }
    const approved = await api(
      'POST',
      `/platform/v1/product-requests/${offer(first).requestId}/approve`,
      token,
      {
        product: {
          name: c.name,
          category: c.category,
          unit: c.unit,
          description: c.description,
          pricing: c.pricing,
          status: c.draft ? 'DRAFT' : 'ACTIVE',
        },
      },
    );
    c.id = approved.catalogProduct.id;
    c.sku = approved.catalogProduct.sku;
    offer(first).id = approved.offerId;
    for (const key of others) {
      const added = await api(
        'POST',
        `/platform/v1/product-requests/${offer(key).requestId}/approve`,
        token,
        { catalogProductId: c.id },
      );
      offer(key).id = added.offerId;
    }
    if (others.length > 0) {
      await api('PUT', `/platform/v1/catalog/${c.id}/preferred-offer`, token, {
        offerId: offer(first).id,
      });
    }
  }
}

type Outcome =
  | 'submitted'
  | 'assigned'
  | 'confirmed'
  | 'packed'
  | 'out'
  | 'delivered'
  | 'invoiced'
  | 'part-paid'
  | 'paid'
  | 'paid+settled'
  | 'paid+booked';

/**
 * One basket, checked out and taken to `outcome`: one order, sent to as many
 * suppliers as its sourcing plan needs, every purchase order going the same way.
 * The payment lands `payLagDays` after delivery.
 */
async function basketScenario(opts: {
  label: string;
  buyer: string;
  items: [string, number][];
  placedDaysAgo: number;
  outcome: Outcome;
  note?: string;
  payLagDays?: number;
  buyerNote?: { note: string; costCenter?: string };
}) {
  const fulfilled = [
    'delivered',
    'invoiced',
    'part-paid',
    'paid',
    'paid+settled',
    'paid+booked',
  ];
  const step: Record<string, Step | null> = {
    submitted: null,
    assigned: null,
    confirmed: 'CONFIRMED',
    packed: 'PACKED',
    out: 'OUT_FOR_DELIVERY',
  };
  const fulfilDays = Math.min(4, Math.max(1, opts.placedDaysAgo - 1));
  const recent = opts.placedDaysAgo === 0;
  const target = recent
    ? hoursAgo(3)
    : daysAgo(opts.placedDaysAgo, 9, 15 + Math.floor(Math.random() * 40));

  const orders = await at(
    `${opts.label}: placed`,
    target,
    recent ? 0.2 : 1,
    async () => {
      const placed = await checkout(opts.buyer, opts.items, opts.note);
      if (opts.buyerNote) {
        await api(
          'POST',
          `/api/v1/orders/${placed[0].id}/notes`,
          await tenantToken(opts.buyer),
          opts.buyerNote,
        );
      }
      return placed;
    },
  );
  if (opts.outcome === 'submitted') return orders;

  const pos = await at(
    `${opts.label}: routed & fulfilled`,
    target + 2 * 3600,
    recent ? 0.5 : fulfilDays * 24,
    async () => {
      const made: { poId: string; supplier: string; orderId: string }[] = [];
      for (const order of orders) {
        const upTo = fulfilled.includes(opts.outcome)
          ? 'DELIVERED'
          : step[opts.outcome];
        for (const { poId, supplier } of await route(order.id)) {
          if (upTo) await fulfil(poId, supplier, upTo);
          made.push({ poId, supplier, orderId: order.id });
        }
      }
      return made;
    },
  );
  if (!fulfilled.includes(opts.outcome) || opts.outcome === 'delivered')
    return orders;

  const invoiceIds = await at(
    `${opts.label}: invoiced`,
    target + (fulfilDays * 24 + 3) * 3600,
    0.5,
    async () => {
      // One invoice per order, however many suppliers fulfilled it.
      const ids: string[] = [];
      for (const order of orders) ids.push(await invoice(order.id));
      return ids;
    },
  );
  if (opts.outcome === 'invoiced') return orders;

  const lag = opts.payLagDays ?? 18;
  await at(
    `${opts.label}: paid`,
    target + (fulfilDays * 24 + lag * 24) * 3600,
    2,
    async () => {
      for (const invoiceId of invoiceIds) {
        await payInvoice(
          invoiceId,
          opts.outcome === 'part-paid' ? 'part' : 'all',
        );
      }
      for (const po of pos) {
        if (opts.outcome === 'paid+settled')
          await settlePayable(po.poId, po.supplier, 'paid');
        if (opts.outcome === 'paid+booked')
          await settlePayable(po.poId, po.supplier, 'booked');
      }
    },
  );
  return orders;
}

async function main() {
  const db = ownerClient();
  await db.connect();
  console.log(`Demo seed → database "${db.database}"`);
  if (RESET) await resetDemo(db);
  await assertEmpty(db);
  await bootstrapAdmin(db);

  // Boot the real API in-process, on a free port.
  // Required here, not imported at the top: NODE_ENV must be set before the app's
  // modules read it.
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { NestFactory } =
    require('@nestjs/core') as typeof import('@nestjs/core');
  const { AppModule } =
    require('../src/app.module') as typeof import('../src/app.module');
  const { configureApp } =
    require('../src/app.setup') as typeof import('../src/app.setup');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const app = await NestFactory.create(AppModule, { logger: ['error'] });
  configureApp(app as never);
  await app.listen(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;

  try {
    console.log('Onboarding staff, buyers and suppliers');
    await at('onboarding', daysAgo(96, 10), 72, onboard);
    console.log('Supplier offers');
    await at('offers', daysAgo(92, 11), 48, supplierOffers);
    console.log("Propanet's catalogue");
    await at('catalogue', daysAgo(89, 10), 30, buildCatalogue);

    console.log('Orders');
    const rashid = 'rashid@alnoor.demo';
    const fatima = 'fatima@alnoor.demo';
    const karim = 'karim@marinabites.demo';
    const nadia = 'nadia@marinabites.demo';
    const hassan = 'hassan@desertpearl.demo';
    const mei = 'mei@desertpearl.demo';

    await basketScenario({
      label: 'Al Noor first rice order',
      buyer: fatima,
      items: [
        ['basmati', 20],
        ['lentils', 10],
        ['tomato', 30],
      ],
      placedDaysAgo: 84,
      outcome: 'paid+settled',
      payLagDays: 21,
    });
    await basketScenario({
      label: 'Marina Bites packaging',
      buyer: karim,
      items: [
        ['takeaway', 6],
        ['foil', 4],
        ['napkins', 5],
      ],
      placedDaysAgo: 78,
      outcome: 'paid+settled',
      payLagDays: 25,
    });
    await basketScenario({
      label: 'Desert Pearl housekeeping + paper',
      buyer: hassan,
      items: [
        ['cleaner', 24],
        ['handsoap', 18],
        ['kitchenroll', 30],
        ['napkins', 6],
      ],
      placedDaysAgo: 71,
      outcome: 'paid+settled',
      payLagDays: 28,
    });
    await basketScenario({
      label: 'Al Noor dairy restock',
      buyer: rashid,
      items: [
        ['milk', 60],
        ['laban', 40],
        ['oj', 20],
      ],
      placedDaysAgo: 64,
      outcome: 'paid+settled',
      payLagDays: 14,
    });
    await basketScenario({
      label: 'Marina Bites oils',
      buyer: nadia,
      items: [
        ['olive', 8],
        ['sunoil', 30],
      ],
      placedDaysAgo: 57,
      outcome: 'paid+settled',
      payLagDays: 20,
    });
    await basketScenario({
      label: 'Al Noor cleaning',
      buyer: rashid,
      items: [
        ['cleaner', 40],
        ['dish', 40],
        ['gloves', 50],
      ],
      placedDaysAgo: 50,
      outcome: 'paid+booked',
      payLagDays: 19,
    });
    await basketScenario({
      label: 'Desert Pearl breakfast dairy',
      buyer: mei,
      items: [
        ['yoghurt', 60],
        ['eggs', 80],
        ['butter', 6],
        ['cheddar', 10],
      ],
      placedDaysAgo: 44,
      outcome: 'paid+booked',
      payLagDays: 16,
    });
    await basketScenario({
      label: 'Al Noor dry goods + film (split)',
      buyer: rashid,
      items: [
        ['jasmine', 15],
        ['sugar', 12],
        ['cling', 24],
      ],
      placedDaysAgo: 41,
      outcome: 'part-paid',
      payLagDays: 25,
    });
    await basketScenario({
      label: 'Marina Bites spices',
      buyer: nadia,
      items: [
        ['pepper', 10],
        ['cumin', 12],
        ['chickpea', 20],
      ],
      placedDaysAgo: 37,
      outcome: 'invoiced',
    });
    await basketScenario({
      label: 'Desert Pearl canned',
      buyer: mei,
      items: [
        ['tuna', 6],
        ['tomato', 18],
      ],
      placedDaysAgo: 30,
      outcome: 'paid',
      payLagDays: 12,
    });
    await basketScenario({
      label: 'Al Noor water',
      buyer: rashid,
      items: [['water', 200]],
      placedDaysAgo: 23,
      outcome: 'paid+settled',
      payLagDays: 9,
    });
    await basketScenario({
      label: 'Marina Bites cups',
      buyer: karim,
      items: [
        ['cups', 5],
        ['kraftbag', 4],
      ],
      placedDaysAgo: 16,
      outcome: 'paid',
      payLagDays: 6,
    });
    await basketScenario({
      label: 'Desert Pearl degreaser',
      buyer: hassan,
      items: [
        ['degreaser', 12],
        ['binbags', 40],
      ],
      placedDaysAgo: 11,
      outcome: 'invoiced',
    });
    await basketScenario({
      label: 'Al Noor flour',
      buyer: fatima,
      items: [['flour', 25]],
      placedDaysAgo: 8,
      outcome: 'delivered',
    });
    await basketScenario({
      label: 'Marina Bites dairy',
      buyer: nadia,
      items: [
        ['milk', 20],
        ['cheddar', 6],
      ],
      placedDaysAgo: 5,
      outcome: 'out',
      note: 'Deliver to the rear loading bay before 7am, ask for Chef Imran.',
    });
    await basketScenario({
      label: 'Desert Pearl rice',
      buyer: mei,
      items: [['basmati', 12]],
      placedDaysAgo: 3,
      outcome: 'packed',
    });
    await basketScenario({
      label: 'Al Noor wipes',
      buyer: rashid,
      items: [['wipes', 120]],
      placedDaysAgo: 2,
      outcome: 'confirmed',
      buyerNote: {
        note: 'For the Ramadan deep-clean programme.',
        costCenter: 'OPS-HK-04',
      },
    });
    await basketScenario({
      label: 'Desert Pearl gloves',
      buyer: hassan,
      items: [['gloves', 30]],
      placedDaysAgo: 1,
      outcome: 'assigned',
    });
    await basketScenario({
      label: 'Al Noor oil',
      buyer: rashid,
      items: [
        ['sunoil', 48],
        ['olive', 4],
      ],
      placedDaysAgo: 0,
      outcome: 'assigned',
    });
    await basketScenario({
      label: 'Marina Bites eggs',
      buyer: nadia,
      items: [
        ['eggs', 40],
        ['butter', 4],
      ],
      placedDaysAgo: 0,
      outcome: 'submitted',
      note: 'Kitchen opens at 6am.',
    });
    await basketScenario({
      label: 'Desert Pearl beverages',
      buyer: hassan,
      items: [
        ['oj', 15],
        ['water', 60],
      ],
      placedDaysAgo: 0,
      outcome: 'submitted',
    });

    // A buyer changes its mind before the supplier confirms.
    const cancelled = await basketScenario({
      label: 'Al Noor cheese (cancelled)',
      buyer: rashid,
      items: [['cheddar', 12]],
      placedDaysAgo: 19,
      outcome: 'submitted',
    });
    await at('Al Noor cheese: cancelled', daysAgo(19, 15), 0.2, async () => {
      await api(
        'PATCH',
        `/api/v1/orders/${cancelled[0].id}/status`,
        await tenantToken(rashid),
        {
          status: 'CANCELLED',
          reason: 'Ordered twice by mistake — duplicate of a branch order.',
        },
      );
    });

    // A supplier declines; Propanet re-routes to the other source.
    const declined = await basketScenario({
      label: 'Marina Bites sunflower oil (declined, re-routed)',
      buyer: nadia,
      items: [['sunoil', 60]],
      placedDaysAgo: 13,
      outcome: 'submitted',
    });
    await at(
      'Marina Bites oil: Emirates Dry Goods declines',
      daysAgo(13, 13),
      3,
      async () => {
        const [{ poId }] = await route(declined[0].id, 'emiratesdry');
        await api(
          'PATCH',
          `/api/v1/purchase-orders/${poId}/status`,
          await ownerOf('emiratesdry'),
          {
            status: 'DECLINED',
            reason: 'Short on 5L tins until next week’s container clears.',
          },
        );
      },
    );
    await at(
      'Marina Bites oil: re-routed to Gulf Fresh and delivered',
      daysAgo(13, 17),
      48,
      async () => {
        const [{ poId }] = await route(declined[0].id, 'gulffresh');
        await fulfil(poId, 'gulffresh', 'DELIVERED');
        await invoice(declined[0].id);
      },
    );

    // Smaller repeat orders, so the volume charts have a steady pulse.
    const REPEATS: [string, [string, number][], number][] = [
      [fatima, [['eggs', 30]], 59],
      [hassan, [['water', 40]], 55],
      [karim, [['cling', 10]], 52],
      [mei, [['milk', 25]], 47],
      [rashid, [['binbags', 30]], 43],
      [nadia, [['laban', 20]], 39],
      [hassan, [['dish', 20]], 34],
      [fatima, [['pepper', 8]], 31],
      [karim, [['olive', 3]], 27],
      [mei, [['wipes', 40]], 25],
      [rashid, [['eggs', 50]], 21],
      [nadia, [['foil', 3]], 18],
      [hassan, [['yoghurt', 30]], 15],
      [fatima, [['sugar', 6]], 12],
      [karim, [['napkins', 4]], 9],
      [mei, [['kitchenroll', 20]], 7],
      [rashid, [['milk', 30]], 6],
      [nadia, [['tomato', 10]], 4],
    ];
    for (const [buyer, items, placedDaysAgo] of REPEATS) {
      await basketScenario({
        label: `Repeat order ${person(buyer).business.name}`,
        buyer,
        items,
        placedDaysAgo,
        outcome:
          placedDaysAgo > 20
            ? 'paid+settled'
            : placedDaysAgo > 8
              ? 'paid'
              : 'delivered',
        payLagDays: Math.min(14, placedDaysAgo - 5),
      });
    }

    console.log('Leads, lists, baskets and support');
    await finishingTouches();

    console.log('Moving activity into the past');
    await backdate(db);
    // Invoices whose 30-day terms have now run out are overdue.
    await api('POST', '/platform/v1/invoices/sweep-overdue', await finance());

    const stats = (
      await db.query(
        `SELECT (SELECT count(*) FROM orders)::int AS orders,
                (SELECT count(*) FROM catalog_products WHERE status = 'ACTIVE')::int AS catalogue,
                (SELECT count(DISTINCT category) FROM catalog_products WHERE status = 'ACTIVE')::int AS categories,
                (SELECT count(*) FROM products WHERE listed)::int AS offers,
                (SELECT count(*) FROM invoices)::int AS invoices,
                (SELECT count(*) FROM supplier_payables)::int AS payables`,
      )
    ).rows[0] as Stats;
    writeCredentials(db.database ?? 'propanet_db', stats);
    console.log(`\nDemo ready. Logins are in ${CREDENTIALS_FILE}`);
  } finally {
    await app.close();
    await db.end();
  }
}

async function finishingTouches() {
  // Leads from the public contact page.
  await at('access requests', daysAgo(4, 10), 70, async () => {
    const leads = [
      {
        companyName: 'Blue Lagoon Café',
        contactName: 'Sofia Petrova',
        email: 'sofia@bluelagoon.demo',
        phone: '+971 50 118 2290',
        country: 'United Arab Emirates',
        interest: 'BUY',
        message:
          'Two cafés in Al Barsha, looking to consolidate dry goods and packaging suppliers.',
      },
      {
        companyName: 'Sharjah Spice Traders',
        contactName: 'Imran Qureshi',
        email: 'imran@sharjahspice.demo',
        phone: '+971 55 640 7781',
        country: 'United Arab Emirates',
        interest: 'SELL',
        message:
          'Importer of whole and ground spices from India and Sri Lanka. 40+ SKUs, can supply weekly.',
      },
      {
        companyName: 'Fujairah Fisheries',
        contactName: 'Saeed Al Kaabi',
        email: 'saeed@fujfish.demo',
        phone: '+971 9 222 3141',
        country: 'United Arab Emirates',
        interest: 'BOTH',
        message: 'We supply frozen seafood and buy packaging in bulk.',
      },
    ];
    for (const lead of leads) await api('POST', '/access-requests', null, lead);
  });
  await at('access request contacted', daysAgo(1, 12), 0.2, async () => {
    const list = await api(
      'GET',
      '/platform/v1/access-requests?limit=50',
      await ops(),
    );
    const fuj = (list.data as { id: string; companyName: string }[]).find(
      (r) => r.companyName === 'Fujairah Fisheries',
    );
    if (fuj) {
      await api(
        'PATCH',
        `/platform/v1/access-requests/${fuj.id}`,
        await ops(),
        {
          status: 'CONTACTED',
          staffNotes:
            'Called Saeed — sending the supplier onboarding pack. Check cold-chain capability.',
        },
      );
    }
  });

  // Saved lists and a basket ready to check out live.
  await at('lists and baskets', hoursAgo(2), 0.5, async () => {
    const rashid = await tenantToken('rashid@alnoor.demo');
    for (const key of [
      'basmati',
      'sunoil',
      'milk',
      'water',
      'cleaner',
      'gloves',
      'tomato',
    ]) {
      await api('POST', '/api/v1/procurement/list', rashid, {
        productId: cat(key).id,
      });
    }
    const fatima = await tenantToken('fatima@alnoor.demo');
    for (const [key, quantity] of [
      ['jasmine', 10],
      ['pepper', 6],
      ['cling', 12],
    ] as const) {
      await api(
        'PUT',
        `/api/v1/procurement/cart/items/${cat(key).id}`,
        fatima,
        { quantity },
      );
    }
    const mei = await tenantToken('mei@desertpearl.demo');
    for (const key of ['yoghurt', 'eggs', 'handsoap', 'napkins']) {
      await api('POST', '/api/v1/procurement/list', mei, {
        productId: cat(key).id,
      });
    }
  });

  // Support: an open read-only grant, and a write grant waiting for a second approver.
  await at('support grants', hoursAgo(1), 0.3, async () => {
    const token = await support();
    await api('POST', '/platform/v1/support/grants', token, {
      businessId: biz('gulffresh').id,
      reason: 'Supplier reports stock levels not updating after a bulk edit.',
      ticketRef: 'SUP-1042',
      readOnly: true,
      durationHours: 8,
    });
    await api('POST', '/platform/v1/support/grants', token, {
      businessId: biz('oasis').id,
      reason:
        'Owner asked us to correct three offer prices entered with a wrong decimal.',
      ticketRef: 'SUP-1047',
      readOnly: false,
      durationHours: 4,
    });
  });
}

// ── The credentials file ─────────────────────────────────────────────────────

const ROLE_NOTES: Record<string, string> = {
  'Platform Admin':
    'Everything on the staff console, including suspending businesses, managing staff and approving write grants.',
  Operations:
    'Onboards businesses and users, runs the catalogue, pricing and product requests, and orders that need suppliers.',
  'Platform Finance':
    'Invoices, buyer payments, supplier payables and payments, audit trail.',
  Support:
    'Read-only oversight; opens audited support grants into a customer account.',
  Owner: 'Every permission in the business.',
  Admin:
    'Everything the business does day to day (buying or selling), plus cancelling orders, billing and reports.',
  'Procurement Manager':
    'Shops the catalogue, places orders, cancels orders.',
  Finance: 'Read-only: orders, invoices and reports.',
  Warehouse:
    'Updates stock and moves purchase orders through confirm → pack → dispatch → deliver.',
  Staff: 'Browse the catalogue and view orders only.',
};

interface Stats {
  orders: number;
  catalogue: number;
  categories: number;
  offers: number;
  invoices: number;
  payables: number;
}

function writeCredentials(dbName: string, stats: Stats) {
  const row = (p: Person, extra = '') =>
    `| ${p.name} | \`${p.email}\` | \`${p.password}\` | ${p.role}${extra} | ${ROLE_NOTES[p.role] ?? ''} |`;
  const header =
    '| Name | Email | Password | Role | Can do |\n|---|---|---|---|---|';

  const section = (title: string, filter: (b: DemoBusiness) => boolean) =>
    BUSINESSES.filter(filter)
      .map(
        (b) =>
          `### ${b.name} — ${b.city}\n\n${header}\n${b.people.map((p) => row(p)).join('\n')}`,
      )
      .join('\n\n');

  const md = `# Propanet demo logins

> **Demo data only.** Generated by \`yarn demo:seed\` on ${new Date().toISOString().slice(0, 10)}
> into the \`${dbName}\` database. These passwords are public to anyone who reads this
> file — never reuse them, and never run the demo seed against a real database.
> To restore the demo to this exact starting point after a presentation:
> \`cd propanet-backend && yarn demo:seed --reset\` (then sign in again).

## Start it

\`\`\`bash
cd propanet-backend && docker compose up -d db && yarn start:dev
\`\`\`

\`\`\`bash
cd Propanet-Web-App && npm run dev
\`\`\`

- Customer sign-in (buyers and suppliers): http://localhost:5173/login
- Propanet staff sign-in: http://localhost:5173/staff/login
- Public "request access" page: http://localhost:5173/contact

## Propanet staff (sign in at /staff/login)

${header}
${STAFF.map((p) => row(p)).join('\n')}

## Buyers (sign in at /login)

${section('Buyers', (b) => b.canBuy)}

## Suppliers (sign in at /login)

${section('Suppliers', (b) => b.canSell)}

## What is in the data

- **${stats.catalogue} Propanet catalogue products** in ${stats.categories} categories, sourced from **${stats.offers} supplier offers**
  (four products have two competing suppliers; product requests, among them the bagasse plate,
  are waiting on the staff desk; one catalogue product, salted butter, is still a draft).
- **${stats.orders} orders over the last three months** in every state: delivered and paid, invoiced,
  part-paid, overdue, out for delivery, packed, confirmed, awaiting supplier confirmation,
  one cancelled by the buyer and one declined by a supplier and re-routed. Every order went to
  its suppliers at checkout, at the price shown.
- **Billing**: ${stats.invoices} invoices (paid, part-paid, issued, overdue) and ${stats.payables} supplier
  payables (paid, booked, open), with payment references.
- **Three access requests** on the staff desk, one already contacted.
- **Support**: an active read-only grant on Gulf Fresh Foods and a write grant on Oasis Hygiene
  waiting for a second approver (approve it as Layla, the Platform Admin).
- Al Noor and Desert Pearl have saved replenishment lists, and **Al Noor has a basket ready to
  check out** (the basket belongs to the business, so Fatima and Rashid both see it).

## Suggested walkthrough

1. **Buyer — Rashid (Al Noor, Procurement Manager).** Dashboard → catalogue (Propanet codes and
   prices only, no supplier anywhere) → orders in every state.
2. **Buyer — Fatima (Al Noor, Owner).** Check out the basket that is waiting (jasmine rice, pepper,
   cling film). It comes from two suppliers, so it
   becomes two Propanet orders — the buyer is never told why.
3. **Supplier — Khalid (Emirates Dry Goods, Owner).** Products → Request a product. It waits for
   Propanet under Requests.
4. **Staff — Omar (Operations).** Product requests → add a supplier to an existing product, or
   create a new one. Orders → open one and see its suppliers and margin. Catalogue → sourcing and
   margins. Businesses → add a user (Propanet creates every login).
5. **Supplier — Ravi (Gulf Fresh, Warehouse) or Khalid (Emirates Dry Goods, Owner).** Purchase
   orders → confirm, pack, dispatch, deliver the one waiting.
   Note that the buyer is never named, only Propanet and a delivery address.
6. **Staff — Priya (Platform Finance).** Invoices (overdue and part-paid) → record a payment.
   Payables → record a supplier payment. Audit trail.
7. **Staff — Daniel (Support) then Layla (Platform Admin).** Support grants; Layla approves the
   pending write grant.
8. **Read-only roles.** Sara (Al Noor, Finance) and Ahmed (Al Noor, Staff) see the same business with
   far fewer actions.

Staff accounts outside \`@${STAFF_DOMAIN}\` (such as one made with \`yarn staff:create\`) are never touched by the seed or by \`--reset\`.
`;
  fs.writeFileSync(CREDENTIALS_FILE, md);
}

main().catch((err) => {
  console.error(
    '\ndemo seed failed:',
    err instanceof Error ? err.message : err,
  );
  process.exit(1);
});
