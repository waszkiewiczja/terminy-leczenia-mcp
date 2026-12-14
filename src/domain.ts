export interface Province {
  code: string;
  name: string;
  cezName: string;
}

export interface CezService {
  code: string;
  name: string;
  nfzBenefit?: string;
}

export interface Service {
  name: string;
  source: "nfz" | "cez";
  code?: string;
}

export interface FetchOptions {
  fetch?: typeof fetch;
}

export interface QueueRecord {
  source: "nfz" | "cez";
  service: string | null;
  provider: string | null;
  place: string | null;
  address: string | null;
  locality: string | null;
  phone: string | null;
  // NFZ PCUS is not necessarily a date (for example, "0 dni").
  pcus: string | null;
  dateSituationAsAt: string | null;
  estimatedDate: string | null;
  dataUpdatedAt: string | null;
  availableWithin40Days: number | null;
  awaiting: number | null;
  removed: number | null;
}

export type SourceStatus =
  | { status: "not_requested"; hasMore: null; error: null }
  | { status: "ok"; hasMore: boolean; error: null }
  | { status: "error"; hasMore: null; error: string };

export interface QueueSearchResult extends Record<string, unknown> {
  service: string;
  province: Province;
  case: 1;
  records: QueueRecord[];
  partial: boolean;
  allSourcesFailed: boolean;
  sources: { nfz: SourceStatus; cez: SourceStatus };
}

export const PROVINCES: readonly Province[] = [
  { code: "01", name: "DOLNOŚLĄSKIE", cezName: "Dolnośląskie" },
  { code: "02", name: "KUJAWSKO-POMORSKIE", cezName: "Kujawsko-pomorskie" },
  { code: "03", name: "LUBELSKIE", cezName: "Lubelskie" },
  { code: "04", name: "LUBUSKIE", cezName: "Lubuskie" },
  { code: "05", name: "ŁÓDZKIE", cezName: "Łódzkie" },
  { code: "06", name: "MAŁOPOLSKIE", cezName: "Małopolskie" },
  { code: "07", name: "MAZOWIECKIE", cezName: "Mazowieckie" },
  { code: "08", name: "OPOLSKIE", cezName: "Opolskie" },
  { code: "09", name: "PODKARPACKIE", cezName: "Podkarpackie" },
  { code: "10", name: "PODLASKIE", cezName: "Podlaskie" },
  { code: "11", name: "POMORSKIE", cezName: "Pomorskie" },
  { code: "12", name: "ŚLĄSKIE", cezName: "Śląskie" },
  { code: "13", name: "ŚWIĘTOKRZYSKIE", cezName: "Świętokrzyskie" },
  { code: "14", name: "WARMIŃSKO-MAZURSKIE", cezName: "Warmińsko-mazurskie" },
  { code: "15", name: "WIELKOPOLSKIE", cezName: "Wielkopolskie" },
  { code: "16", name: "ZACHODNIOPOMORSKIE", cezName: "Zachodniopomorskie" },
];

export const CEZ_SERVICES: readonly CezService[] = [
  { code: "1100", name: "PORADNIA KARDIOLOGICZNA" },
  { code: "1101", name: "PORADNIA KARDIOLOGICZNA DLA DZIECI" },
  { code: "1102", name: "PORADNIA WAD SERCA" },
  { code: "1103", name: "PORADNIA WAD SERCA DLA DZIECI" },
  { code: "1104", name: "PORADNIA NADCIŚNIENIA TĘTNICZEGO" },
  { code: "1105", name: "PORADNIA NADCIŚNIENIA TĘTNICZEGO DLA DZIECI" },
  { code: "1106", name: "PORADNIA ZABURZEŃ RYTMU SERCA" },
  {
    code: "1120",
    name: "PORADNIA CHORÓB NACZYŃ",
    nfzBenefit: "PORADNIA CHORÓB NACZYŃ",
  },
  { code: "1121", name: "PORADNIA CHORÓB NACZYŃ DLA DZIECI" },
  { code: "1562", name: "PORADNIA KONTROLI STYMULATORÓW" },
  {
    code: "2302",
    name: "ZAKŁAD / OŚRODEK REHABILITACJI KARDIOLOGICZNEJ",
    nfzBenefit: "ZAKŁAD/OŚRODEK REHABILITACJI KARDIOLOGICZNEJ",
  },
  {
    code: "4308",
    name: "REHABILITACJA KARDIOLOGICZNA (STACJONARNA – WARIANT)",
  },
  {
    code: "4309",
    name: "REHABILITACJA KARDIOLOGICZNA (STACJONARNA/INNA FORMA)",
  },
];

const NFZ_URL = "https://apinfz.nfz.gov.pl/app-itl-api-pcus/queues";
const CEZ_URL = "https://pacjent.gov.pl/pucs-api/queues";
// Published by the reference service, not an official NFZ endpoint.
const CATALOG_URL = "https://terminy-leczenia-nfz.pl/dane/meta.json";
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const CATALOG_TTL_MS = 60 * 60 * 1000;
const PAGE_LIMIT = 25;
const MAX_RESULTS = 50;

function normalized(value: string): string {
  return value
    .trim()
    .replace(/\s+/g, " ")
    .toLocaleLowerCase("pl")
    .replace(/ł/g, "l")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function validInput(value: unknown, label: string, minLength = 1): string {
  if (typeof value !== "string") throw new Error(`${label}: wymagany tekst`);
  if (value.length > 250 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`${label}: nieprawidłowa długość lub znaki`);
  }
  const result = value.trim().replace(/\s+/g, " ");
  if (result.length < minLength) {
    throw new Error(`${label}: nieprawidłowa długość lub znaki`);
  }
  return result;
}

export function resolveProvince(value: string): Province {
  const query = validInput(value, "Województwo");
  const province = PROVINCES.find(
    (p) => p.code === query || normalized(p.name) === normalized(query),
  );
  if (!province) throw new Error("Nieznane województwo");
  return { ...province };
}

function findCezService(name: string): CezService | undefined {
  const key = normalized(name);
  return CEZ_SERVICES.find(
    (service) =>
      normalized(service.name) === key ||
      (service.nfzBenefit !== undefined &&
        normalized(service.nfzBenefit) === key),
  );
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(): never {
  throw new Error("Nieprawidłowa odpowiedź źródła");
}

function text(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return invalid();
  return value;
}

function count(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    return invalid();
  return value;
}

async function getJson(
  url: URL | string,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  const response = await fetchImpl(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const length = response.headers.get("content-length");
  if (length && Number(length) > MAX_BODY_BYTES)
    throw new Error("Odpowiedź przekracza limit rozmiaru");
  if (!response.body) return invalid();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new Error("Odpowiedź przekracza limit rozmiaru");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let body = "";
  for (const chunk of chunks) body += decoder.decode(chunk, { stream: true });
  body += decoder.decode();
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return invalid();
  }
}

interface CatalogCache {
  expires: number;
  names?: string[];
  pending?: Promise<string[]>;
}
const catalogCaches = new WeakMap<typeof fetch, CatalogCache>();

async function catalog(fetchImpl: typeof fetch): Promise<string[]> {
  let cache = catalogCaches.get(fetchImpl);
  if (!cache) {
    cache = { expires: 0 };
    catalogCaches.set(fetchImpl, cache);
  }
  if (cache.names && cache.expires > Date.now()) return cache.names;
  if (cache.pending) return cache.pending;
  const entry = cache;
  const pending = (async () => {
    try {
      const value = await getJson(CATALOG_URL, fetchImpl);
      if (
        !object(value) ||
        !Array.isArray(value.services) ||
        value.services.length > 10_000 ||
        !value.services.every(
          (name: unknown) =>
            typeof name === "string" &&
            name.trim().length > 0 &&
            name.length <= 250,
        )
      ) {
        return invalid();
      }
      entry.names = value.services as string[];
      entry.expires = Date.now() + CATALOG_TTL_MS;
      return entry.names;
    } catch (error) {
      const message =
        error instanceof Error && /^HTTP \d{3}$/.test(error.message)
          ? ` (${error.message})`
          : "";
      throw new Error(
        `Katalog świadczeń jest niedostępny lub nieprawidłowy${message}`,
      );
    } finally {
      entry.pending = undefined;
    }
  })();
  entry.pending = pending;
  return pending;
}

/** Searches a cached third-party catalog; an unavailable catalog is an explicit error. */
export async function searchServices(
  query: string,
  options?: FetchOptions,
): Promise<Service[]> {
  const key = normalized(validInput(query, "Zapytanie", 2));
  const names = await catalog(options?.fetch ?? globalThis.fetch);
  const services: Service[] = CEZ_SERVICES.map(({ name, code }) => ({
    name,
    code,
    source: "cez",
  }));
  const seen = new Set(
    CEZ_SERVICES.flatMap((s) => [
      normalized(s.name),
      ...(s.nfzBenefit ? [normalized(s.nfzBenefit)] : []),
    ]),
  );
  for (const name of names) {
    const keyName = normalized(name);
    if (!seen.has(keyName)) {
      seen.add(keyName);
      services.push({ name, source: "nfz" });
    }
  }
  return services
    .filter(
      (s) =>
        normalized(s.name).includes(key) ||
        (s.source === "cez" &&
          CEZ_SERVICES.some(
            (cez) =>
              cez.code === s.code &&
              cez.nfzBenefit !== undefined &&
              normalized(cez.nfzBenefit).includes(key),
          )),
    )
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name, "pl") || a.source.localeCompare(b.source),
    )
    .slice(0, MAX_RESULTS);
}

function nfzRecord(entry: unknown): QueueRecord {
  if (!object(entry) || !object(entry.attributes)) return invalid();
  const a = entry.attributes;
  if (a.case !== 1) return invalid();
  if (a.dates != null && !object(a.dates)) return invalid();
  if (a.statistics != null && !object(a.statistics)) return invalid();
  const dates = object(a.dates) ? a.dates : {};
  const stats = object(a.statistics) ? a.statistics : {};
  if (stats["provider-data"] != null && !object(stats["provider-data"]))
    return invalid();
  const providerData = object(stats["provider-data"])
    ? stats["provider-data"]
    : {};
  return {
    source: "nfz",
    service: text(a.benefit),
    provider: text(a.provider),
    place: text(a.place),
    address: text(a.address),
    locality: text(a.locality),
    phone: text(a.phone),
    pcus: text(dates.pcus),
    dateSituationAsAt: text(dates["date-situation-as-at"]),
    estimatedDate: null,
    dataUpdatedAt: text(providerData.update),
    availableWithin40Days: null,
    awaiting: count(providerData.awaiting),
    removed: count(providerData.removed),
  };
}

function cezRecord(entry: unknown): QueueRecord {
  if (!object(entry) || !object(entry.mus)) return invalid();
  const mus = entry.mus;
  return {
    source: "cez",
    service: text(mus.nazwaKoduSpecjalnosci),
    provider: text(mus.nazwaPodmiotu),
    place: text(mus.nazwaKomorki),
    address: text(mus.adres),
    locality: text(mus.miejscowosc),
    phone: text(mus.telefon),
    pcus: null,
    dateSituationAsAt: null,
    estimatedDate: text(entry.szacowanyTermin),
    dataUpdatedAt: text(entry.dataAktualizacji),
    availableWithin40Days: count(entry.liczbaTerminow40Dni),
    awaiting: null,
    removed: null,
  };
}

interface Page {
  records: QueueRecord[];
  hasMore: boolean;
}

async function nfzPage(
  service: string,
  province: Province,
  fetchImpl: typeof fetch,
): Promise<Page> {
  const url = new URL(NFZ_URL);
  url.search = new URLSearchParams({
    page: "1",
    limit: String(PAGE_LIMIT),
    format: "json",
    case: "1",
    province: province.code,
    benefit: service,
  }).toString();
  const value = await getJson(url, fetchImpl);
  if (
    !object(value) ||
    !object(value.links) ||
    !(value.links.next === null || typeof value.links.next === "string") ||
    !(value.data === null || Array.isArray(value.data)) ||
    (Array.isArray(value.errors)
      ? value.errors.length > 0
      : Boolean(value.errors))
  )
    return invalid();
  const entries = value.data ?? [];
  if (entries.length > PAGE_LIMIT) return invalid();
  return {
    records: entries.map(nfzRecord),
    hasMore: value.links.next !== null && value.links.next !== "",
  };
}

async function cezPage(
  service: CezService,
  province: Province,
  fetchImpl: typeof fetch,
): Promise<Page> {
  const url = new URL(CEZ_URL);
  // For CeZ the absence of case means stable; case=1 means urgent.
  url.search = new URLSearchParams({
    code: service.code,
    province: province.cezName,
    page: "1",
  }).toString();
  const value = await getJson(url, fetchImpl);
  if (!object(value) || !object(value.meta)) return invalid();
  const meta = value.meta;
  const limit = count(meta.liczbaElementowNaStronie);
  const total = count(meta.calkowitaLiczbaElementow);
  if (
    meta.numerStrony !== 1 ||
    limit === null ||
    limit < 1 ||
    limit > 1000 ||
    total === null ||
    (Array.isArray(value.errors)
      ? value.errors.length > 0
      : Boolean(value.errors))
  )
    return invalid();
  let entries: unknown[];
  if (
    value.status === false &&
    Array.isArray(value.data) &&
    value.data.length === 0 &&
    total === 0
  ) {
    entries = [];
  } else if (
    value.status === true &&
    object(value.data) &&
    Array.isArray(value.data.terminyLeczenia)
  ) {
    entries = value.data.terminyLeczenia;
  } else return invalid();
  if (entries.length > limit || entries.length > total) return invalid();
  return { records: entries.map(cezRecord), hasMore: limit < total };
}

/** Fetches at most one page per applicable source. No global earliest-date claim is made. */
export async function searchQueues(
  input: { service: string; province: string },
  options?: FetchOptions,
): Promise<QueueSearchResult> {
  if (
    !object(input) ||
    Object.keys(input).some((key) => key !== "service" && key !== "province")
  ) {
    throw new Error("Dozwolone są wyłącznie świadczenie i województwo");
  }
  const requestedService = validInput(input.service, "Świadczenie");
  const province = resolveProvince(input.province);
  const service = findCezService(requestedService);
  const fetchImpl = options?.fetch ?? globalThis.fetch;
  const sources: QueueSearchResult["sources"] = {
    nfz: { status: "not_requested", hasMore: null, error: null },
    cez: { status: "not_requested", hasMore: null, error: null },
  };
  const jobs: Array<{ source: "nfz" | "cez"; run: () => Promise<Page> }> = [];
  if (service)
    jobs.push({
      source: "cez",
      run: () => cezPage(service, province, fetchImpl),
    });
  if (!service || service.nfzBenefit)
    jobs.push({
      source: "nfz",
      run: () =>
        nfzPage(service?.nfzBenefit ?? requestedService, province, fetchImpl),
    });
  const pages = await Promise.all(
    jobs.map(async ({ source, run }) => {
      try {
        const page = await run();
        sources[source] = { status: "ok", hasMore: page.hasMore, error: null };
        return page.records;
      } catch (error) {
        // Do not expose network exception messages, URLs, or user-supplied values.
        const detail =
          error instanceof Error && /^HTTP \d{3}$/.test(error.message)
            ? error.message
            : "Niedostępne lub nieprawidłowe dane";
        sources[source] = { status: "error", hasMore: null, error: detail };
        return [];
      }
    }),
  );
  const failed = jobs.filter(
    ({ source }) => sources[source].status === "error",
  ).length;
  return {
    service: service?.name ?? requestedService,
    province,
    case: 1,
    records: pages.flat(),
    partial:
      failed > 0 || jobs.some(({ source }) => sources[source].hasMore === true),
    allSourcesFailed: failed === jobs.length,
    sources,
  };
}
