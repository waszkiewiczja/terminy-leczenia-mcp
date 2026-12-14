import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CEZ_SERVICES,
  PROVINCES,
  resolveProvince,
  searchQueues,
  searchServices,
} from "../src/domain.js";

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;

function mockFetch(handler: Handler): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    assert.ok(init);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.deepEqual(init.headers, { Accept: "application/json" });
    assert.ok(init.signal instanceof AbortSignal);
    return handler(new URL(input instanceof Request ? input.url : input), init);
  }) as typeof fetch;
}

function nfzResponse(next: string | null = null) {
  return {
    links: { next },
    data: [
      {
        type: "queue",
        id: "one",
        attributes: {
          case: 1,
          benefit: "PORADNIA CHORÓB NACZYŃ",
          provider: "Placówka NFZ",
          place: "Poradnia",
          address: "Ulica 1",
          locality: "Łódź",
          phone: "123",
          dates: { pcus: "0 dni", "date-situation-as-at": "2026-12-01" },
          statistics: {
            "provider-data": { awaiting: 0, removed: 2, update: "2026-11" },
          },
        },
      },
    ],
  };
}

function cezResponse(total = 1) {
  return {
    status: true,
    meta: {
      numerStrony: 1,
      liczbaElementowNaStronie: 20,
      calkowitaLiczbaElementow: total,
    },
    data: {
      terminyLeczenia: [
        {
          szacowanyTermin: "2026-12-20",
          dataAktualizacji: "2026-12-02",
          liczbaTerminow40Dni: 7,
          mus: {
            nazwaKoduSpecjalnosci: "PORADNIA CHORÓB NACZYŃ",
            nazwaPodmiotu: "Placówka CeZ",
            nazwaKomorki: "Poradnia",
            adres: "ŁÓDŹ, ULICA 2",
            telefon: "456",
          },
        },
      ],
    },
  };
}

test("województwa rozpoznają kod NFZ i nazwy bez polskich znaków", () => {
  assert.equal(PROVINCES.length, 16);
  assert.equal(new Set(PROVINCES.map((province) => province.code)).size, 16);
  for (const province of PROVINCES) {
    assert.deepEqual(resolveProvince(province.code), province);
    assert.deepEqual(
      resolveProvince(province.name.toLocaleLowerCase("pl")),
      province,
    );
    assert.deepEqual(resolveProvince(province.cezName), province);
  }
  assert.equal(resolveProvince("  lOdZkIe  ").code, "05");
  assert.equal(resolveProvince("swietokrzyskie").cezName, "Świętokrzyskie");
  assert.equal(resolveProvince("warminsko-mazurskie").code, "14");
  for (const value of ["", "1", "00", "17", "Polska"]) {
    assert.throws(() => resolveProvince(value));
  }
});

test("katalog CeZ zawiera 13 specjalności i tylko dwa odpowiedniki NFZ", () => {
  assert.equal(CEZ_SERVICES.length, 13);
  assert.equal(new Set(CEZ_SERVICES.map((s) => s.code)).size, 13);
  assert.deepEqual(
    CEZ_SERVICES.filter((s) => s.nfzBenefit).map((s) => s.code),
    ["1120", "2302"],
  );
});

test("wyszukiwanie katalogowe łączy źródła, usuwa aliasy, ogranicza wynik i buforuje", async () => {
  let calls = 0;
  const fetchImpl = mockFetch(async (url) => {
    calls++;
    assert.equal(url.href, "https://terminy-leczenia-nfz.pl/dane/meta.json");
    return Response.json({
      services: [
        "PORADNIA KARDIOLOGICZNA",
        "PORADNIA CHORÓB NACZYŃ",
        "ZAKŁAD/OŚRODEK REHABILITACJI KARDIOLOGICZNEJ",
        "PORADNIA OKULISTYCZNA",
        "PORADNIA OKULISTYCZNA",
        ...Array.from({ length: 60 }, (_, i) => `PORADNIA TESTOWA ${i}`),
      ],
    });
  });
  const [cardiology, eye] = await Promise.all([
    searchServices("kardiologiczn", { fetch: fetchImpl }),
    searchServices("okulistyczna", { fetch: fetchImpl }),
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(eye, [{ name: "PORADNIA OKULISTYCZNA", source: "nfz" }]);
  assert.equal(
    cardiology.filter((s) => s.name === "PORADNIA KARDIOLOGICZNA").length,
    1,
  );
  assert.ok(cardiology.some((s) => s.source === "cez" && s.code === "2302"));
  assert.ok(
    !cardiology.some(
      (s) => s.source === "nfz" && s.name.startsWith("ZAKŁAD/OŚRODEK"),
    ),
  );
  assert.equal(
    (await searchServices("testowa", { fetch: fetchImpl })).length,
    50,
  );
  assert.equal(
    (await searchServices("chorob naczyn", { fetch: fetchImpl }))[0]?.code,
    "1120",
  );
  assert.equal(
    (await searchServices("zaklad/osrodek", { fetch: fetchImpl }))[0]?.code,
    "2302",
  );
  assert.equal(calls, 1);
});

test("błędy katalogu są jawne i nie są zapamiętywane", async () => {
  let calls = 0;
  const fetchImpl = mockFetch(() => {
    calls++;
    return calls === 1
      ? Response.json({ wrong: [] })
      : Response.json({ services: ["BADANIE"] });
  });
  await assert.rejects(
    searchServices("badanie", { fetch: fetchImpl }),
    /Katalog świadczeń/,
  );
  assert.deepEqual(await searchServices("badanie", { fetch: fetchImpl }), [
    { name: "BADANIE", source: "nfz" },
  ]);
  assert.equal(calls, 2);
  await assert.rejects(
    searchServices("kardiolog", {
      fetch: mockFetch(() => new Response("error", { status: 503 })),
    }),
    /Katalog świadczeń.*503/,
  );
  await assert.rejects(searchServices("x", { fetch: fetchImpl }));
  await assert.rejects(searchServices("x".repeat(251), { fetch: fetchImpl }));
  assert.equal(calls, 2);
});

test("zwykłe świadczenie kierowane jest wyłącznie do NFZ i zachowuje daty oraz PCUS", async () => {
  let calls = 0;
  const fetchImpl = mockFetch((url) => {
    calls++;
    assert.equal(
      url.origin + url.pathname,
      "https://apinfz.nfz.gov.pl/app-itl-api-pcus/queues",
    );
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      page: "1",
      limit: "25",
      format: "json",
      case: "1",
      province: "05",
      benefit: "PORADNIA OKULISTYCZNA",
    });
    return Response.json(nfzResponse("/queues?page=2"));
  });
  const result = await searchQueues(
    { service: "PORADNIA OKULISTYCZNA", province: "lodzkie" },
    { fetch: fetchImpl },
  );
  assert.equal(calls, 1);
  assert.equal(result.case, 1);
  assert.equal(result.partial, true);
  assert.equal(result.allSourcesFailed, false);
  assert.deepEqual(result.sources.nfz, {
    status: "ok",
    hasMore: true,
    error: null,
  });
  assert.deepEqual(result.sources.cez, {
    status: "not_requested",
    hasMore: null,
    error: null,
  });
  assert.equal(result.records[0].pcus, "0 dni");
  assert.equal(result.records[0].estimatedDate, null);
  assert.equal(result.records[0].dateSituationAsAt, "2026-12-01");
  assert.equal(result.records[0].dataUpdatedAt, "2026-11");
  assert.equal(result.records[0].awaiting, 0);
});

test("wszystkie specjalności CeZ oraz obydwa wyjątki są poprawnie kierowane", async () => {
  for (const selected of CEZ_SERVICES) {
    const calls: URL[] = [];
    const fetchImpl = mockFetch((url) => {
      calls.push(url);
      return Response.json(
        url.hostname === "pacjent.gov.pl" ? cezResponse() : nfzResponse(),
      );
    });
    const result = await searchQueues(
      { service: selected.name, province: "07" },
      { fetch: fetchImpl },
    );
    assert.equal(calls.length, selected.nfzBenefit ? 2 : 1, selected.name);
    const cez = calls.find((url) => url.hostname === "pacjent.gov.pl");
    assert.ok(cez);
    assert.equal(cez.pathname, "/pucs-api/queues");
    assert.deepEqual(Object.fromEntries(cez.searchParams), {
      code: selected.code,
      province: "Mazowieckie",
      page: "1",
    });
    const nfz = calls.find((url) => url.hostname === "apinfz.nfz.gov.pl");
    assert.equal(nfz?.searchParams.get("benefit"), selected.nfzBenefit);
    assert.equal(result.sources.cez.status, "ok");
    assert.equal(
      result.sources.nfz.status,
      selected.nfzBenefit ? "ok" : "not_requested",
    );
    assert.equal(result.partial, false);
  }
});

test("alias NFZ świadczenia CeZ odpytuje obydwa źródła po jednej stronie", async () => {
  const calls: URL[] = [];
  const fetchImpl = mockFetch((url) => {
    calls.push(url);
    return Response.json(
      url.hostname === "pacjent.gov.pl" ? cezResponse(21) : nfzResponse(),
    );
  });
  const result = await searchQueues(
    { service: "zaklad/osrodek rehabilitacji kardiologicznej", province: "12" },
    { fetch: fetchImpl },
  );
  assert.equal(calls.length, 2);
  assert.equal(
    calls
      .find((url) => url.hostname === "pacjent.gov.pl")
      ?.searchParams.get("code"),
    "2302",
  );
  assert.equal(
    calls
      .find((url) => url.hostname === "pacjent.gov.pl")
      ?.searchParams.get("province"),
    "Śląskie",
  );
  assert.equal(
    calls
      .find((url) => url.hostname === "apinfz.nfz.gov.pl")
      ?.searchParams.get("benefit"),
    "ZAKŁAD/OŚRODEK REHABILITACJI KARDIOLOGICZNEJ",
  );
  assert.deepEqual(result.sources.cez, {
    status: "ok",
    hasMore: true,
    error: null,
  });
  assert.equal(result.partial, true);
  const record = result.records.find((r) => r.source === "cez");
  assert.equal(record?.estimatedDate, "2026-12-20");
  assert.equal(record?.dataUpdatedAt, "2026-12-02");
  assert.equal(record?.availableWithin40Days, 7);
});

test("błąd pojedynczego lub wszystkich źródeł jest jawny i nie ujawnia szczegółów sieci", async () => {
  const fetchImpl = mockFetch((url) => {
    if (url.hostname === "pacjent.gov.pl")
      throw new Error("secret https://example.test/private");
    return Response.json(nfzResponse());
  });
  const partial = await searchQueues(
    { service: "PORADNIA CHORÓB NACZYŃ", province: "07" },
    { fetch: fetchImpl },
  );
  assert.equal(partial.partial, true);
  assert.equal(partial.allSourcesFailed, false);
  assert.equal(partial.records.length, 1);
  assert.deepEqual(partial.sources.cez, {
    status: "error",
    hasMore: null,
    error: "Niedostępne lub nieprawidłowe dane",
  });
  const failed = await searchQueues(
    { service: "PORADNIA CHORÓB NACZYŃ", province: "07" },
    {
      fetch: mockFetch(() => new Response("limited", { status: 429 })),
    },
  );
  assert.equal(failed.partial, true);
  assert.equal(failed.allSourcesFailed, true);
  assert.deepEqual(failed.records, []);
  assert.equal(failed.sources.nfz.error, "HTTP 429");
  assert.equal(failed.sources.cez.error, "HTTP 429");
});

test("źródła odrzucają niepoprawne odpowiedzi, ale akceptują prawidłowe puste wyniki", async () => {
  for (const body of [
    {},
    { links: {}, data: [] },
    { links: { next: null }, data: [null] },
    { links: { next: null }, data: null, errors: ["problem"] },
    { links: { next: null }, data: [{ attributes: { case: 2 } }] },
    {
      links: { next: null },
      data: [{ attributes: { case: 1, dates: { pcus: 42 } } }],
    },
  ]) {
    const result = await searchQueues(
      { service: "BADANIE", province: "01" },
      { fetch: mockFetch(() => Response.json(body)) },
    );
    assert.equal(result.allSourcesFailed, true);
    assert.equal(result.sources.nfz.status, "error");
  }
  for (const body of [
    {},
    {
      status: true,
      meta: {
        numerStrony: 2,
        liczbaElementowNaStronie: 20,
        calkowitaLiczbaElementow: 0,
      },
      data: { terminyLeczenia: [] },
    },
    { ...cezResponse(), errors: ["problem"] },
    { ...cezResponse(), data: { terminyLeczenia: [{ mus: null }] } },
  ]) {
    const result = await searchQueues(
      { service: "PORADNIA KARDIOLOGICZNA", province: "01" },
      { fetch: mockFetch(() => Response.json(body)) },
    );
    assert.equal(result.allSourcesFailed, true);
    assert.equal(result.sources.cez.status, "error");
  }
  const nfzEmpty = await searchQueues(
    { service: "BADANIE", province: "01" },
    {
      fetch: mockFetch(() =>
        Response.json({ data: [], links: { next: null } }),
      ),
    },
  );
  assert.equal(nfzEmpty.partial, false);
  assert.equal(nfzEmpty.allSourcesFailed, false);
  const cezEmpty = await searchQueues(
    { service: "PORADNIA KARDIOLOGICZNA", province: "01" },
    {
      fetch: mockFetch(() =>
        Response.json({
          status: false,
          data: [],
          meta: {
            numerStrony: 1,
            liczbaElementowNaStronie: 20,
            calkowitaLiczbaElementow: 0,
          },
        }),
      ),
    },
  );
  assert.equal(cezEmpty.partial, false);
  assert.deepEqual(cezEmpty.records, []);
});

test("walidacja wejścia i limit odpowiedzi działają przed interpretacją danych", async () => {
  let calls = 0;
  const fetchImpl = mockFetch(() => {
    calls++;
    return Response.json({});
  });
  await assert.rejects(
    searchQueues({ service: " ", province: "07" }, { fetch: fetchImpl }),
  );
  await assert.rejects(
    searchQueues(
      { service: "x".repeat(251), province: "07" },
      { fetch: fetchImpl },
    ),
  );
  await assert.rejects(
    searchQueues({ service: "x\ny", province: "07" }, { fetch: fetchImpl }),
  );
  await assert.rejects(
    searchQueues({ service: "BADANIE", province: "99" }, { fetch: fetchImpl }),
  );
  await assert.rejects(
    searchQueues(
      { service: "BADANIE", province: "07", locality: "Łódź" } as never,
      { fetch: fetchImpl },
    ),
  );
  assert.equal(calls, 0);
  const oversized = mockFetch(
    () => new Response("x", { headers: { "content-length": "5242881" } }),
  );
  const result = await searchQueues(
    { service: "BADANIE", province: "07" },
    { fetch: oversized },
  );
  assert.equal(result.allSourcesFailed, true);
  await assert.rejects(
    searchServices("badanie", { fetch: oversized }),
    /Katalog świadczeń/,
  );
});

test("limit odczytu działa bez Content-Length, a anulowanie jest błędem źródła", async () => {
  const tooLarge = mockFetch(
    () => new Response(new Uint8Array(5 * 1024 * 1024 + 1)),
  );
  const oversized = await searchQueues(
    { service: "BADANIE", province: "01" },
    { fetch: tooLarge },
  );
  assert.equal(oversized.sources.nfz.status, "error");
  const aborted = await searchQueues(
    { service: "PORADNIA KARDIOLOGICZNA", province: "01" },
    {
      fetch: mockFetch(() => {
        throw new DOMException("timeout", "TimeoutError");
      }),
    },
  );
  assert.equal(aborted.sources.cez.status, "error");
  assert.equal(aborted.allSourcesFailed, true);
});
