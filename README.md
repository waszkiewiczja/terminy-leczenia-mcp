# Terminy leczenia NFZ — serwer MCP

Publiczny, przeznaczony do odczytu serwer MCP wyszukujący informacje o terminach leczenia w NFZ i Centrum e-Zdrowia (CeZ). Nie wymaga konta, logowania ani klucza API. Nie jest usługą NFZ ani CeZ i nie umożliwia rezerwacji wizyty.

## Wymagania i uruchomienie

Wymagany jest Node.js 20.19 lub nowszy oraz npm. W katalogu projektu:

```powershell
npm ci
npm run build
npm test
npm start
```

Domyślny adres HTTP to `http://127.0.0.1:3000/mcp` (MCP Streamable HTTP, tryb bezstanowy); `http://127.0.0.1:3000/health` służy do sprawdzania dostępności. `GET /mcp` i `DELETE /mcp` zwracają 405, ponieważ serwer nie obsługuje trwałej sesji ani osobnego strumienia SSE. MCP używa `POST /mcp`.

`npm run dev` uruchamia serwer deweloperski z obserwowaniem zmian. W VS Code można uruchomić konfigurację debugowania **MCP: serwer HTTP** — przed startem automatycznie buduje projekt. Konfiguracja klienta `.vscode/mcp.json` używa lokalnego transportu stdio i wymaga wcześniejszego `npm run build`; otwórz ten katalog jako folder roboczy VS Code. Transport stdio można też uruchomić przez `node dist/index.js --stdio`.

## Narzędzia

1. `list_provinces` — lista województw i dwucyfrowych kodów oddziałów NFZ.
2. `search_services` — wyszukiwanie do 50 świadczeń według fragmentu nazwy. Katalog świadczeń NFZ pobierany jest ze strony aplikacji `terminy-leczenia-nfz.pl`, nie bezpośrednio z oficjalnego API NFZ; lista 13 specjalności CeZ jest wbudowana. Katalog jest buforowany przez godzinę na instancję. Jego awaria jest zwracana jako błąd narzędzia.
3. `search_queues` — wymagane `service` i `province`: odpowiednio najlepiej dokładna nazwa z `search_services` oraz nazwa województwa lub jego kod NFZ. Nie ma filtrów miasta, placówki, dzieci ani kategorii.

Przykładowy przebieg: wyszukaj `kardiolog` za pomocą `search_services`, wybierz dokładną nazwę `PORADNIA KARDIOLOGICZNA` i przekaż ją do `search_queues` razem z województwem `07` albo `mazowieckie`. Rozpoznawanie źródeł CeZ wymaga dokładnej nazwy z katalogu; dowolna inna fraza jest wysyłana do NFZ jako wyszukiwanie tekstowe.

## Interpretacja wyników

- Wyszukiwana jest wyłącznie kategoria **przypadek stabilny**. Decyzję o kategorii podejmuje właściwy personel medyczny.
- Zwracana jest maksymalnie pierwsza strona z każdego właściwego źródła: do 25 rekordów NFZ i jedna strona CeZ. Nie ma obecnie pobierania dalszych stron. Kolejność nie gwarantuje najwcześniejszego terminu spośród wszystkich wyników.
- `sources` pokazuje status i `hasMore` dla każdego źródła. `partial: true` oznacza dalsze strony lub błąd części źródeł. `allSourcesFailed: true` oznacza niepowodzenie wszystkich zapytań i jest również błędem narzędzia MCP — nie oznacza braku terminów.
- NFZ zwraca `pcus` jako prognozowany czas, niekoniecznie datę; CeZ może zwrócić `estimatedDate`. Wynik zawiera źródło i dostępne daty aktualizacji. Nie wszystkie źródła dostarczają każdą informację.
- Dane są informacyjne, mogą być niekompletne lub nieaktualne. Termin i dostępność należy potwierdzić bezpośrednio w placówce.

## Konfiguracja

Zmienne środowiskowe:

| Zmienna | Domyślnie | Znaczenie |
| --- | --- | --- |
| `PORT` | `3000` | Port HTTP. |
| `MCP_HOST` | `127.0.0.1` | Interfejs nasłuchiwania. |
| `MCP_ALLOWED_HOSTS` | brak dodatkowych | Dodatkowe dozwolone nazwy hostów, rozdzielone przecinkami, bez portów i bez wildcardów; `localhost`, `127.0.0.1` i `[::1]` są zawsze dozwolone. |
| `MCP_ALLOWED_ORIGINS` | brak | Dokładne dozwolone originy HTTP(S) przeglądarek, rozdzielone przecinkami. Domyślnie każde żądanie z `Origin` jest odrzucane; klienci serwerowi bez tego nagłówka mogą korzystać z endpointu. |

Przykład lokalny w PowerShell:

```powershell
$env:PORT = '3001'
npm start
```

## Ochrona i wdrożenie publiczne

Domyślna konfiguracja nasłuchuje **tylko lokalnie**. Serwer odrzuca niedozwolone nagłówki `Host` i `Origin`, ogranicza treść żądania do 16 KB, nie przyjmuje żądań zbiorczych JSON-RPC i stosuje limit 10 równoległych operacji w procesie. Operacja źródłowa jest liczona do jej zakończenia także po rozłączeniu klienta. Zapytania do źródeł mają timeout 15 sekund, ograniczenie wielkości odpowiedzi i wyłączone przekierowania. Domyślnie nie są zapisywane treści zapytań, odpowiedzi ani adresy IP w logach aplikacji; dostawcy infrastruktury mogą stosować własne logowanie.

Serwer nie wymaga Redis ani innej bazy dla limitów. **Nie ma dokładnego limitu 1 wyszukiwania na sekundę ani 5 na minutę.** Przy lokalnym uruchomieniu obowiązuje niezależny limit 120 żądań HTTP MCP na minutę na adres IP, przechowywany w pamięci procesu. Nagłówki przekazujące IP nie są zaufane. Limit ten nie jest współdzielony między procesami i nie zastępuje ochrony brzegu przed publicznym udostępnieniem. W adapterze Vercel jest wyłączony, ponieważ widziałby adres proxy i mógł blokować wielu użytkowników jednocześnie.

## Przygotowanie do Vercel

1. Zaimportuj repozytorium do Vercel jako osobny projekt (Framework Preset **Other**, Root Directory katalog tego projektu). Ustaw `MCP_ALLOWED_HOSTS` na publiczne domeny projektu, bez protokołu i portu. Ustaw również `NODEJS_HELPERS=0` dla środowisk, w których uruchamiana jest funkcja, aby Express sam kontrolował wielkość i parsowanie żądań. Zmienne ustaw osobno dla Preview i Production; po zmianie wymagane jest nowe wdrożenie.
2. Vercel zapewnia HTTPS. `VERCEL_URL` pozwala na użycie unikalnej domeny wdrożenia, o ile automatyczne zmienne systemowe są włączone; aliasy produkcyjne i preview trzeba dodać do `MCP_ALLOWED_HOSTS`. Opcjonalne przeglądarkowe `MCP_ALLOWED_ORIGINS` muszą być dokładnymi originami, np. `https://example.com`. Używając klienta serwerowego bez `Origin`, pozostaw listę pustą. Sprawdź również ustawienia ochrony deploymentu Preview/Production — wymagana przez nią autoryzacja może zablokować publicznego klienta MCP.
3. Przed publicznym wdrożeniem skonfiguruj w Vercel Firewall regułę ograniczającą **cały ruch** do `/mcp` według IP, z odpowiedzią 429, dopasowaną do planu i klientów. Obejmuje ona również żądania inicjalizacji i listowania narzędzi, więc limit nie może utrudniać połączenia MCP. Vercel WAF ma minimalne okno 10 s i liczniki regionalne, dlatego nie zapewnia dokładnego limitu 1/s i 5/min. WAF może być płatny lub mieć limit planu; zweryfikuj ustawienia. Konieczne są również zabezpieczenia przed zbyt dużymi i powolnymi żądaniami oraz przegląd logów.
4. Najpierw przetestuj Preview: `GET /health`, handshake i listowanie, wyszukiwanie, działanie reguły WAF oraz niedozwolone `Host`/`Origin`. Sprawdź prawdziwym klientem MCP, czy reaguje na 429 i `Retry-After`; nie wszyscy klienci automatycznie ponawiają żądania. Następnie dopiero opublikuj produkcyjnie.

Pliki projektu przygotowują funkcję Vercel, ale **nie tworzą reguły WAF ani samego wdrożenia**. Routing i zachowanie platformy należy potwierdzić na Preview. Limity współbieżności nadal są lokalne dla instancji.

Nie należy zapisywać pełnych zapytań i odpowiedzi, gdyż świadczenie i województwo mogą ujawniać informacje o zdrowiu. Przed produkcyjnym udostępnieniem trzeba zweryfikować politykę prywatności, ustawienia logów hostingu i zasady dostępu do źródeł danych. Klient MCP i jego dostawca również mogą przetwarzać treść zapytań.

## Testy

`npm test` uruchamia testy domenowe ze sztucznymi odpowiedziami źródeł oraz integracyjne testy klienta MCP przez HTTP i stdio. Testy nie wymagają połączenia z NFZ ani CeZ. `npm run typecheck` sprawdza typy, a `npm audit` — znane podatności zależności.

Dokumentacja protokołu: https://modelcontextprotocol.io/; SDK: https://github.com/modelcontextprotocol/typescript-sdk.