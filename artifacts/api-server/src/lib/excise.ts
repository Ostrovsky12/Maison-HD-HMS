/**
 * Excise goods (alcohol, tobacco) for the restaurant: УКТЗЕД codes, excise
 * stamps (марки акцизного податку) and their binding to fiscal receipt lines.
 *
 * Rules this module implements (Закон 265/95-ВР, розд. II, ст. 3; наказ МФУ
 * №329 від 08.06.2021; Закон 1914-IX з 01.01.2022; ІПК ДПС №3874/ІПК/16-31-07-05-11
 * від 18.07.2025):
 *  - a receipt line for an excise good carries its УКТЗЕД code;
 *  - a receipt line for alcohol carries the excise stamp (серія та номер /
 *    цифрове значення штрих-коду марки);
 *  - by the glass / in cocktails the stamp of the bottle is captured when the
 *    bottle is opened (first portion); later portions from that open bottle
 *    reuse it without a new scan;
 *  - a bottle sold whole needs its own stamp per unit.
 */

// ─── УКТЗЕД ──────────────────────────────────────────────────────────────────

/** XSD DGUKTZED (check01.xsd): 10, 8, 6 or 4 digits, or 00 + 3 digits. */
const UKTZED_PATTERN = /^(?:\d{10}|\d{8}|\d{6}|\d{4}|00\d{3})$/;

/** Strip spaces/dots ("2208 60 11 00" → "2208601100"); null when not a valid code. */
export function normalizeUktzed(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const digits = String(value).replace(/[\s.\-]/g, "");
  if (!digits) return null;
  return UKTZED_PATTERN.test(digits) ? digits : null;
}

/** Excise headings of УКТЗЕД used in a restaurant: alcohol 2203–2208, tobacco 2402–2404. */
export function isExciseUktzed(code: string | null | undefined): boolean {
  if (!code) return false;
  return /^(220[3-8]|240[2-4])/.test(code);
}

export function isAlcoholUktzed(code: string | null | undefined): boolean {
  return !!code && /^220[3-8]/.test(code);
}

export type UktzedEntry = {
  code: string;
  title: string;
  /** Lower-case stems; a match on a whole word or word start counts. */
  keywords: string[];
  alcohol: boolean;
};

/**
 * Subheading-level (6-digit) codes: valid in the receipt and unambiguous for
 * a product type. The full 10-digit code from the supplier's invoice is more
 * precise and always wins when staff enter it.
 */
export const UKTZED_DICTIONARY: UktzedEntry[] = [
  { code: "220300", title: "Пиво солодове", alcohol: true,
    keywords: ["пиво", "пива", "beer", "lager", "лагер", "ель", "ale", "стаут", "stout", "портер", "porter", "ipa", "apa", "пшеничне", "weiss", "weizen", "pilsner", "пілснер", "corona", "heineken", "stella", "оболонь", "чернігівське", "львівське", "guinness"] },
  { code: "220410", title: "Вина ігристі", alcohol: true,
    keywords: ["ігрист", "шампанськ", "champagne", "prosecco", "просекко", "cava", "asti", "асті", "брют", "brut", "spumante", "crémant", "cremant", "креман", "sparkling", "moët", "moet", "мартіні асті"] },
  { code: "220421", title: "Вина виноградні (посуд до 2 л), у т.ч. кріплені", alcohol: true,
    keywords: ["вино", "вина", "wine", "мерло", "merlot", "каберне", "cabernet", "шардоне", "chardonnay", "совіньйон", "sauvignon", "піно", "pinot", "рислінг", "riesling", "рожеве", "rosé", "rose", "сухе", "напівсолодке", "напівсухе", "malbec", "мальбек", "rioja", "ріоха", "chianti", "к'янті", "кьянті", "портвейн", "porto", "херес", "sherry", "мадера", "madeira", "саперав", "tempranillo", "темпранільо", "шираз", "shiraz", "syrah", "гевюрцтрамінер", "аліготе", "кагор"] },
  { code: "220422", title: "Вина виноградні (посуд 2–10 л, bag-in-box)", alcohol: true,
    keywords: ["bag-in-box", "bib", "вино в коробці", "вино розливне"] },
  { code: "220510", title: "Вермути (посуд до 2 л)", alcohol: true,
    keywords: ["вермут", "vermouth", "martini", "мартіні", "cinzano", "чінзано", "чинзано"] },
  { code: "220600", title: "Сидр, перрі, медовуха, саке та інші зброджені напої", alcohol: true,
    keywords: ["сидр", "cider", "перрі", "perry", "медовуха", "mead", "саке", "sake"] },
  { code: "220820", title: "Коньяк, бренді, граппа (спирти з винограду)", alcohol: true,
    keywords: ["коньяк", "cognac", "бренді", "brandy", "арманьяк", "armagnac", "граппа", "grappa", "піско", "pisco", "метакса", "metaxa", "hennessy", "хеннессі", "шустов", "таврія", "чача"] },
  { code: "220830", title: "Віскі", alcohol: true,
    keywords: ["віскі", "виски", "whisky", "whiskey", "бурбон", "bourbon", "скотч", "scotch", "jameson", "джеймсон", "джемісон", "jack daniel", "джек деніелс", "johnnie walker", "джонні вокер", "chivas", "чівас", "ballantine", "балантайнс", "macallan", "glenfiddich"] },
  { code: "220840", title: "Ром і тафія", alcohol: true,
    keywords: ["ром", "rum", "ron", "bacardi", "бакарді", "captain morgan", "капітан морган", "havana", "гавана", "kraken", "кракен"] },
  { code: "220850", title: "Джин і ялівцева горілка", alcohol: true,
    keywords: ["джин", "gin", "женевер", "genever", "beefeater", "бифітер", "біфітер", "bombay", "бомбей", "gordon", "гордонс", "tanqueray", "hendrick"] },
  { code: "220860", title: "Горілка", alcohol: true,
    keywords: ["горілка", "горілки", "водка", "vodka", "nemiroff", "немирів", "немиров", "хортиця", "khortytsa", "absolut", "абсолют", "finlandia", "фінляндія", "smirnoff", "смірнофф", "grey goose", "зелена марка", "мороша", "medoff", "медофф", "first guild", "перша гільдія"] },
  { code: "220870", title: "Лікери та наливки", alcohol: true,
    keywords: ["лікер", "liqueur", "ликер", "наливка", "амарето", "amaretto", "бейліс", "baileys", "куантро", "cointreau", "ягермайстер", "jägermeister", "jagermeister", "самбука", "sambuca", "трипл сек", "triple sec", "kahlua", "калуа", "limoncello", "лімончело", "blue curacao", "блю кюрасао", "малібу", "malibu"] },
  { code: "220890", title: "Інші міцні напої: текіла, мескаль, абсент, кальвадос, біттери, настоянки", alcohol: true,
    keywords: ["текіла", "текила", "tequila", "мескаль", "mezcal", "абсент", "absinthe", "кальвадос", "calvados", "сливовиця", "ракія", "rakia", "бітер", "біттер", "bitter", "аперитив", "aperitivo", "aperol", "апероль", "campari", "кампарі", "настоянка", "бехеровка", "becherovka", "узо", "ouzo", "соджу", "soju", "бальзам"] },
  { code: "220710", title: "Спирт етиловий неденатурований (≥80% об.)", alcohol: true,
    keywords: ["спирт етиловий", "етиловий спирт", "спирт харчовий"] },
  { code: "240210", title: "Сигари, сигарили", alcohol: false,
    keywords: ["сигара", "сигари", "сигарил", "cigar", "cigarillo"] },
  { code: "240220", title: "Сигарети з тютюном", alcohol: false,
    keywords: ["сигарети", "цигарки", "cigarettes", "marlboro", "мальборо", "parliament", "парламент", "winston", "вінстон"] },
  { code: "240311", title: "Тютюн для кальяну", alcohol: false,
    keywords: ["кальян", "hookah", "тютюн для кальяну", "shisha", "шиша", "darkside", "al fakher", "аль факер"] },
  { code: "240411", title: "Тютюнові стіки для нагрівання (IQOS, glo)", alcohol: false,
    keywords: ["стіки", "стики", "heets", "terea", "iqos", "айкос", "glo", "neo sticks"] },
  { code: "240412", title: "Рідини для електронних сигарет з нікотином", alcohol: false,
    keywords: ["рідина для", "е-сигарет", "вейп", "vape", "pod", "под-систем", "жижа"] },
];

export type UktzedSuggestion = {
  code: string;
  title: string;
  source: "history" | "dictionary";
  /** Why it was suggested, shown to staff. */
  hint: string;
  alcohol: boolean;
};

function wordStarts(text: string): string[] {
  return text.toLowerCase().replace(/[«»"“”().,;:!?/\\]+/g, " ").split(/\s+/).filter(Boolean);
}

/** Keyword match on word starts, so "gin" doesn't match "ginger", but "ігрист" matches "ігристе". */
function matchesKeyword(name: string, words: string[], keyword: string): boolean {
  if (keyword.includes(" ")) return name.includes(keyword);
  if (keyword.length <= 3) return words.includes(keyword);
  return words.some(word => word.startsWith(keyword));
}

/**
 * Dictionary suggestions for a product name. Volume (litres per container)
 * moves wine to the 2–10 l subheading.
 */
export function suggestUktzedByName(rawName: string, opts: { volumeL?: number | null } = {}): UktzedSuggestion[] {
  const name = String(rawName || "").toLowerCase().trim();
  if (name.length < 2) return [];
  const words = wordStarts(name);
  const scored: { entry: UktzedEntry; score: number; keyword: string }[] = [];
  for (const entry of UKTZED_DICTIONARY) {
    let best = 0;
    let bestKeyword = "";
    for (const keyword of entry.keywords) {
      if (matchesKeyword(name, words, keyword) && keyword.length > best) {
        best = keyword.length;
        bestKeyword = keyword;
      }
    }
    if (best > 0) scored.push({ entry, score: best, keyword: bestKeyword });
  }
  // Specific spirits beat the generic "вино"/"пиво" (e.g. "Вермут Martini", "Вино ігристе").
  const specificity: Record<string, number> = { "220421": -2, "220300": -1 };
  scored.sort((a, b) => (b.score + (specificity[b.entry.code] ?? 0)) - (a.score + (specificity[a.entry.code] ?? 0)));
  let result = scored.map(({ entry, keyword }) => ({
    code: entry.code,
    title: entry.title,
    source: "dictionary" as const,
    hint: `за словом «${keyword}»`,
    alcohol: entry.alcohol,
  }));
  if (opts.volumeL && opts.volumeL > 2 && opts.volumeL <= 10) {
    result = result.map(s => s.code === "220421"
      ? { ...s, code: "220422", title: "Вина виноградні (посуд 2–10 л, bag-in-box)", hint: `${s.hint}, об'єм ${opts.volumeL} л` }
      : s);
  }
  const seen = new Set<string>();
  return result.filter(s => (seen.has(s.code) ? false : (seen.add(s.code), true)));
}

export function uktzedTitle(code: string | null | undefined): string | null {
  if (!code) return null;
  const entry = UKTZED_DICTIONARY.find(e => code.startsWith(e.code));
  return entry?.title ?? null;
}

// ─── Excise stamps ───────────────────────────────────────────────────────────

export type ParsedStamp = {
  /** Value written to EXCISELABEL (≤64 chars). */
  label: string;
  kind: "paper" | "electronic";
  series: string | null;
  number: string | null;
};

const PAPER_STAMP = /([A-ZА-ЯІЇЄҐ]{4})\s*[-№#]?\s*(\d{6})(?!\d)/u;

/**
 * Parse a scanned or typed stamp. Paper stamps: 4-letter series + 6-digit
 * number (also extracted from a longer scanner string). Electronic stamps
 * (e-Акциз, DataMatrix): the scanned value is kept as-is, without control
 * characters, up to the 64 characters the receipt field allows.
 */
export function parseExciseStamp(raw: unknown): ParsedStamp | null {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!text) return null;
  const upper = text.toUpperCase();
  const paper = upper.match(PAPER_STAMP);
  if (paper && upper.replace(/[\s\-№#]/g, "").length <= 12) {
    return { label: `${paper[1]}${paper[2]}`, kind: "paper", series: paper[1], number: paper[2] };
  }
  const compact = text.replace(/\s+/g, "");
  if (compact.length < 8) return null;
  if (paper && compact.length <= 24) {
    return { label: `${paper[1]}${paper[2]}`, kind: "paper", series: paper[1], number: paper[2] };
  }
  return { label: compact.slice(0, 64), kind: "electronic", series: null, number: null };
}

/**
 * Beer (2203) and cider/perry (2206, low-alcohol) are excise goods with
 * УКТЗЕД in the receipt, but are not marked with excise stamps.
 */
export function isStampExempt(uktzed: string | null | undefined, name?: string | null, alcoholPct?: number | null): boolean {
  if (!uktzed) return false;
  if (uktzed.startsWith("2203")) return true;
  if (uktzed.startsWith("2206")) {
    if (alcoholPct !== null && alcoholPct !== undefined && alcoholPct > 0) return alcoholPct <= 8.5;
    return /сидр|перрі|cider|perry/i.test(String(name || ""));
  }
  return false;
}

// ─── Units ───────────────────────────────────────────────────────────────────

/** Consumption in these units is whole containers: each needs its own stamp. */
export function isWholeUnit(unit: string | null | undefined): boolean {
  const u = String(unit || "").trim().toLowerCase();
  return ["шт", "пляш", "пляшка", "бут", "банка", "пач", "упак"].includes(u);
}

// ─── Order resolution ────────────────────────────────────────────────────────

export type ExciseIngredientUse = {
  ingredientId: number;
  name: string;
  uktzed: string | null;
  alcoholPct: number;
  /** Consumed per one order unit, in the ingredient's base unit. */
  quantity: number;
  unit: string;
  whole: boolean;
  /** Beer / cider: УКТЗЕД only, no stamp. */
  stampExempt?: boolean;
};

export type ExciseNeed =
  | { type: "open_bottle"; ingredientId: number; ingredientName: string }
  | { type: "unit_stamps"; required: number; scanned: number; ingredientId: number | null; itemId: number | null; name: string }
  | { type: "uktzed"; itemId: number | null; name: string }
  | { type: "tech_card"; itemId: number | null; name: string };

export type ExciseLine = {
  orderItemId: number;
  itemId: number | null;
  name: string;
  quantity: number;
  mode: "pour" | "unit";
  uktzed: string | null;
  uktzedSource: "item" | "ingredient" | null;
  /** Stamps that go into the receipt line. */
  labels: string[];
  /** Open bottles used by a pour line. */
  openStampIds: number[];
  /** Stamps scanned for a whole-unit line. */
  unitStampIds: number[];
  missing: ExciseNeed[];
};

export type OrderExcise = {
  lines: ExciseLine[];
  missing: ExciseNeed[];
  complete: boolean;
};

/**
 * Pick the receipt УКТЗЕД for a cocktail/pour line: the item's own code wins;
 * otherwise the excise ingredient with the most pure alcohol per portion.
 */
export function pickLineUktzed(itemUktzed: string | null, uses: ExciseIngredientUse[]): { code: string | null; source: "item" | "ingredient" | null } {
  const own = normalizeUktzed(itemUktzed);
  if (own) return { code: own, source: "item" };
  const ranked = uses
    .filter(u => normalizeUktzed(u.uktzed))
    .map(u => ({ u, weight: u.quantity * (u.alcoholPct > 0 ? u.alcoholPct : 1) }))
    .sort((a, b) => b.weight - a.weight);
  const top = ranked[0]?.u;
  return top ? { code: normalizeUktzed(top.uktzed), source: "ingredient" } : { code: null, source: null };
}

type Db = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

const UNIT_CONV: Record<string, Record<string, number>> = {
  "г": { "кг": 0.001, "г": 1 }, "мл": { "л": 0.001, "мл": 1 },
  "кг": { "г": 1000, "кг": 1 }, "л": { "мл": 1000, "л": 1 },
};
const unitFactor = (from: string, to: string) => (from === to ? 1 : UNIT_CONV[from]?.[to] ?? 1);

let schemaReady: Promise<void> | null = null;

/** Idempotent DDL, following the project's ADD COLUMN IF NOT EXISTS convention. */
export function ensureExciseSchema(db: Db): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      await db.query(`ALTER TABLE fb_ingredients ADD COLUMN IF NOT EXISTS is_excise BOOLEAN NOT NULL DEFAULT false`);
      await db.query(`ALTER TABLE fb_ingredients ADD COLUMN IF NOT EXISTS uktzed_code VARCHAR(10)`);
      await db.query(`ALTER TABLE fb_ingredients ADD COLUMN IF NOT EXISTS alcohol_volume_pct NUMERIC(5,2)`);
      await db.query(`ALTER TABLE fb_stock_receipt_items ADD COLUMN IF NOT EXISTS uktzed_code VARCHAR(10)`);
      await db.query(`ALTER TABLE fb_stock_receipt_items ADD COLUMN IF NOT EXISTS is_excise BOOLEAN NOT NULL DEFAULT false`);
      await db.query(`ALTER TABLE fb_stock_receipt_items ADD COLUMN IF NOT EXISTS excise_stamps JSONB NOT NULL DEFAULT '[]'::jsonb`);
      await db.query(`
        CREATE TABLE IF NOT EXISTS fb_excise_stamps (
          id              SERIAL PRIMARY KEY,
          organization_id INT NOT NULL,
          label           VARCHAR(64) NOT NULL,
          raw_value       TEXT,
          stamp_kind      VARCHAR(16) NOT NULL DEFAULT 'paper',
          series          VARCHAR(8),
          number          VARCHAR(16),
          ingredient_id   INT,
          item_id         INT,
          receipt_id      INT,
          status          VARCHAR(16) NOT NULL DEFAULT 'in_stock',
          opened_at       TIMESTAMPTZ,
          opened_by       INT,
          finished_at     TIMESTAMPTZ,
          finished_by     INT,
          sold_at         TIMESTAMPTZ,
          created_by      INT,
          created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE (organization_id, label)
        )`);
      await db.query(`CREATE INDEX IF NOT EXISTS idx_fb_excise_stamps_open ON fb_excise_stamps (organization_id, ingredient_id, status)`);
      await db.query(`
        CREATE TABLE IF NOT EXISTS fb_excise_stamp_uses (
          id              SERIAL PRIMARY KEY,
          organization_id INT NOT NULL,
          stamp_id        INT NOT NULL REFERENCES fb_excise_stamps(id) ON DELETE CASCADE,
          order_id        INT NOT NULL,
          order_item_id   INT NOT NULL,
          use_kind        VARCHAR(8) NOT NULL DEFAULT 'unit',
          status          VARCHAR(12) NOT NULL DEFAULT 'reserved',
          created_by      INT,
          created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE (order_item_id, stamp_id)
        )`);
      await db.query(`CREATE INDEX IF NOT EXISTS idx_fb_excise_stamp_uses_order ON fb_excise_stamp_uses (organization_id, order_id)`);
    })().catch(error => { schemaReady = null; throw error; });
  }
  return schemaReady;
}

/** Excise ingredients consumed by one unit of a menu item (recipe card → tech_card → direct link). */
export async function exciseUsesForItem(db: Db, orgId: number, itemId: number): Promise<{ item: any; uses: ExciseIngredientUse[]; linked: boolean }> {
  const { rows: itemRows } = await db.query(
    `SELECT id, name, is_alcohol, uktzed_code, item_type, tech_card, ingredient_id
       FROM fb_items WHERE id = $1 AND organization_id = $2`, [itemId, orgId]);
  const item = itemRows[0];
  if (!item) return { item: null, uses: [], linked: false };
  const lines: { ingredientId: number; quantity: number; unit: string }[] = [];
  const { rows: rc } = await db.query(
    `SELECT id, yield_quantity FROM fb_recipe_cards
      WHERE menu_item_id = $1 AND organization_id = $2 AND is_active = true LIMIT 1`, [itemId, orgId]);
  if (rc[0]) {
    const { rows } = await db.query(
      `SELECT ingredient_id, net_quantity, unit FROM fb_recipe_card_items WHERE recipe_id = $1`, [rc[0].id]);
    const yieldQty = Number(rc[0].yield_quantity) || 1;
    for (const r of rows) lines.push({ ingredientId: Number(r.ingredient_id), quantity: Number(r.net_quantity) / yieldQty, unit: r.unit });
  } else if (Array.isArray(item.tech_card) && item.tech_card.length && item.item_type !== "goods") {
    for (const l of item.tech_card) {
      if (l?.ingredient_id && Number(l.brutto) > 0) lines.push({ ingredientId: Number(l.ingredient_id), quantity: Number(l.brutto), unit: l.unit || "г" });
    }
  } else if (item.ingredient_id) {
    lines.push({ ingredientId: Number(item.ingredient_id), quantity: 1, unit: "" });
  }
  if (!lines.length) return { item, uses: [], linked: false };
  const ids = [...new Set(lines.map(l => l.ingredientId))];
  const { rows: ings } = await db.query(
    `SELECT id, name, unit, is_excise, uktzed_code, alcohol_volume_pct, category
       FROM fb_ingredients WHERE organization_id = $1 AND id = ANY($2::int[])`, [orgId, ids]);
  const byId = new Map(ings.map((i: any) => [Number(i.id), i]));
  const uses: ExciseIngredientUse[] = [];
  for (const line of lines) {
    const ing: any = byId.get(line.ingredientId);
    if (!ing) continue;
    const excise = ing.is_excise === true || ing.category === "Алкоголь" || isExciseUktzed(normalizeUktzed(ing.uktzed_code));
    if (!excise) continue;
    const unit = line.unit || ing.unit;
    const quantity = line.unit ? line.quantity * unitFactor(line.unit, ing.unit) : line.quantity;
    uses.push({
      ingredientId: Number(ing.id), name: ing.name, uktzed: normalizeUktzed(ing.uktzed_code),
      alcoholPct: Number(ing.alcohol_volume_pct) || 0, quantity, unit: ing.unit,
      whole: isWholeUnit(ing.unit) && isWholeUnit(unit),
      stampExempt: isStampExempt(normalizeUktzed(ing.uktzed_code), ing.name, Number(ing.alcohol_volume_pct) || null),
    });
  }
  return { item, uses, linked: true };
}

/**
 * Work out, for every line of an order, its УКТЗЕД and stamps, and what staff
 * still have to scan. Read-only.
 */
export async function resolveOrderExcise(db: Db, orgId: number, orderId: number): Promise<OrderExcise> {
  await ensureExciseSchema(db);
  const { rows: orderItems } = await db.query(
    `SELECT oi.id, oi.item_id, oi.name, oi.quantity
       FROM fb_order_items oi
      WHERE oi.order_id = $1 AND oi.organization_id = $2 AND oi.status <> 'cancelled'
      ORDER BY oi.id`, [orderId, orgId]);
  const { rows: reserved } = await db.query(
    `SELECT u.order_item_id, s.id, s.label
       FROM fb_excise_stamp_uses u JOIN fb_excise_stamps s ON s.id = u.stamp_id
      WHERE u.organization_id = $1 AND u.order_id = $2 AND u.use_kind = 'unit' AND u.status IN ('reserved', 'sold')
      ORDER BY u.id`, [orgId, orderId]);
  const lines: ExciseLine[] = [];
  const openCache = new Map<number, { id: number; label: string } | null>();
  const openBottle = async (ingredientId: number) => {
    if (!openCache.has(ingredientId)) {
      const { rows } = await db.query(
        `SELECT id, label FROM fb_excise_stamps
          WHERE organization_id = $1 AND ingredient_id = $2 AND status = 'open'
          ORDER BY opened_at DESC NULLS LAST, id DESC LIMIT 1`, [orgId, ingredientId]);
      openCache.set(ingredientId, rows[0] ? { id: Number(rows[0].id), label: rows[0].label } : null);
    }
    return openCache.get(ingredientId)!;
  };

  for (const oi of orderItems) {
    if (!oi.item_id) continue;
    const { item, uses: allUses, linked } = await exciseUsesForItem(db, orgId, Number(oi.item_id));
    if (!item) continue;
    const itemUktzed = normalizeUktzed(item.uktzed_code);
    const itemIsExcise = item.is_alcohol === true || isExciseUktzed(itemUktzed);
    if (!itemIsExcise && allUses.length === 0) continue;
    // Stamps are only for marked goods; beer/cider carry УКТЗЕД alone.
    const uses = allUses.filter(u => !u.stampExempt);

    const quantity = Math.max(1, Math.round(Number(oi.quantity) || 1));
    const wholeUses = uses.filter(u => u.whole);
    const pourUses = uses.filter(u => !u.whole);
    const itemExempt = allUses.length > 0 ? uses.length === 0 : isStampExempt(itemUktzed, item.name, null);
    const alcohol = !itemExempt && (item.is_alcohol === true || isAlcoholUktzed(itemUktzed) || uses.some(u => isAlcoholUktzed(u.uktzed) || u.alcoholPct > 0));
    // Bottle/can sold whole: direct goods link in pieces/bottles, or an
    // excise item without any warehouse link.
    const mode: "pour" | "unit" = pourUses.length > 0 ? "pour" : "unit";
    const { code, source } = pickLineUktzed(item.uktzed_code, allUses);
    const line: ExciseLine = {
      orderItemId: Number(oi.id), itemId: Number(oi.item_id), name: oi.name, quantity,
      mode, uktzed: code, uktzedSource: source, labels: [], openStampIds: [], unitStampIds: [], missing: [],
    };
    if (!code) line.missing.push({ type: "uktzed", itemId: Number(oi.item_id), name: oi.name });
    // An alcohol cocktail whose tech card has no ingredient marked as alcohol:
    // asking for "one stamp per bottle" would be wrong, ask to fix the card.
    if (alcohol && linked && allUses.length === 0 && item.item_type !== "goods") {
      line.missing.push({ type: "tech_card", itemId: Number(oi.item_id), name: oi.name });
      lines.push(line);
      continue;
    }

    if (alcohol) {
      for (const use of pourUses) {
        const bottle = await openBottle(use.ingredientId);
        if (bottle) {
          if (!line.openStampIds.includes(bottle.id)) {
            line.openStampIds.push(bottle.id);
            line.labels.push(bottle.label);
          }
        } else {
          line.missing.push({ type: "open_bottle", ingredientId: use.ingredientId, ingredientName: use.name });
        }
      }
      if (mode === "unit" || wholeUses.length) {
        const perUnit = Math.max(1, wholeUses.reduce((sum, u) => sum + Math.max(1, Math.round(u.quantity)), 0));
        const required = quantity * perUnit;
        const mine = reserved.filter((r: any) => Number(r.order_item_id) === Number(oi.id));
        for (const r of mine) { line.unitStampIds.push(Number(r.id)); line.labels.push(r.label); }
        if (mine.length < required) {
          line.missing.push({
            type: "unit_stamps", required, scanned: mine.length,
            ingredientId: wholeUses[0]?.ingredientId ?? null, itemId: Number(oi.item_id), name: oi.name,
          });
        }
      }
    }
    lines.push(line);
  }
  const missing = lines.flatMap(l => l.missing);
  return { lines, missing, complete: missing.length === 0 };
}

/** After payment: whole-unit stamps become sold; pour uses are journaled. */
export async function commitOrderExcise(db: Db, orgId: number, orderId: number, excise: OrderExcise, userId?: number | null) {
  for (const line of excise.lines) {
    for (const stampId of line.unitStampIds) {
      await db.query(
        `UPDATE fb_excise_stamp_uses SET status = 'sold'
          WHERE organization_id = $1 AND order_item_id = $2 AND stamp_id = $3`, [orgId, line.orderItemId, stampId]);
      await db.query(
        `UPDATE fb_excise_stamps SET status = 'sold', sold_at = NOW()
          WHERE organization_id = $1 AND id = $2`, [orgId, stampId]);
    }
    for (const stampId of line.openStampIds) {
      await db.query(
        `INSERT INTO fb_excise_stamp_uses (organization_id, stamp_id, order_id, order_item_id, use_kind, status, created_by)
         VALUES ($1,$2,$3,$4,'pour','sold',$5) ON CONFLICT (order_item_id, stamp_id) DO NOTHING`,
        [orgId, stampId, orderId, line.orderItemId, userId ?? null]);
    }
  }
}

/** Upsert a stamp row; returns it. Never moves a stamp that belongs to another ingredient. */
export async function upsertStamp(db: Db, orgId: number, parsed: ParsedStamp, raw: string, fields: {
  ingredientId?: number | null; itemId?: number | null; receiptId?: number | null; userId?: number | null;
}) {
  const { rows } = await db.query(
    `INSERT INTO fb_excise_stamps (organization_id, label, raw_value, stamp_kind, series, number, ingredient_id, item_id, receipt_id, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (organization_id, label) DO UPDATE SET
       ingredient_id = COALESCE(fb_excise_stamps.ingredient_id, EXCLUDED.ingredient_id),
       item_id       = COALESCE(fb_excise_stamps.item_id, EXCLUDED.item_id),
       receipt_id    = COALESCE(fb_excise_stamps.receipt_id, EXCLUDED.receipt_id)
     RETURNING *`,
    [orgId, parsed.label, raw.slice(0, 500), parsed.kind, parsed.series, parsed.number,
     fields.ingredientId ?? null, fields.itemId ?? null, fields.receiptId ?? null, fields.userId ?? null]);
  return rows[0];
}

/** Org setting: "strict" blocks payment until stamps are scanned, "warn" only reports. */
export async function exciseMode(db: Db, orgId: number): Promise<"strict" | "warn"> {
  try {
    const { rows } = await db.query(
      `SELECT data FROM fb_config_settings WHERE organization_id = $1 AND section = 'excise' LIMIT 1`, [orgId]);
    return rows[0]?.data?.mode === "warn" ? "warn" : "strict";
  } catch {
    return "strict";
  }
}

/**
 * Validate a menu item before save. An alcohol item needs УКТЗЕД: its own, or
 * one inherited from the excise ingredients of its tech card / linked goods
 * (a cocktail takes the code of its main spirit).
 */
export async function checkItemExcise(db: Db, orgId: number, item: {
  is_alcohol?: boolean | null; uktzed_code?: string | null; tech_card?: any; ingredient_id?: number | null; item_type?: string | null;
}): Promise<{ error?: string; uktzed: string | null; inherited: string | null; containsExcise: boolean }> {
  await ensureExciseSchema(db);
  const raw = item.uktzed_code;
  const own = normalizeUktzed(raw);
  if (raw && String(raw).trim() && !own) {
    return { error: "Код УКТЗЕД має містити 4, 6, 8 або 10 цифр (напр. 2208 60 або 2208601100)", uktzed: null, inherited: null, containsExcise: false };
  }
  const ids: number[] = [];
  const lines: { ingredientId: number; quantity: number }[] = [];
  if (Array.isArray(item.tech_card) && item.item_type !== "goods") {
    for (const l of item.tech_card) if (l?.ingredient_id) { ids.push(Number(l.ingredient_id)); lines.push({ ingredientId: Number(l.ingredient_id), quantity: Number(l.brutto) || 0 }); }
  }
  if (item.ingredient_id) { ids.push(Number(item.ingredient_id)); lines.push({ ingredientId: Number(item.ingredient_id), quantity: 1 }); }
  let uses: ExciseIngredientUse[] = [];
  if (ids.length) {
    const { rows } = await db.query(
      `SELECT id, name, unit, category, is_excise, uktzed_code, alcohol_volume_pct FROM fb_ingredients
        WHERE organization_id = $1 AND id = ANY($2::int[])`, [orgId, [...new Set(ids)]]);
    const byId = new Map(rows.map((r: any) => [Number(r.id), r]));
    uses = lines.flatMap(line => {
      const ing: any = byId.get(line.ingredientId);
      if (!ing || !(ing.is_excise === true || ing.category === "Алкоголь" || isExciseUktzed(normalizeUktzed(ing.uktzed_code)))) return [];
      return [{ ingredientId: line.ingredientId, name: ing.name, uktzed: normalizeUktzed(ing.uktzed_code), alcoholPct: Number(ing.alcohol_volume_pct) || 0, quantity: line.quantity, unit: ing.unit, whole: isWholeUnit(ing.unit) }];
    });
  }
  const inherited = pickLineUktzed(null, uses).code;
  const containsExcise = uses.length > 0;
  if ((item.is_alcohol || containsExcise) && !own && !inherited) {
    return {
      error: containsExcise
        ? `Інгредієнт «${uses[0].name}» без коду УКТЗЕД. Додайте код в інгредієнті або вкажіть його тут.`
        : "Для алкогольної позиції обов'язковий код УКТЗЕД — він потрапляє у фіскальний чек. Скористайтеся підказкою за назвою.",
      uktzed: null, inherited: null, containsExcise,
    };
  }
  return { uktzed: own, inherited, containsExcise };
}
