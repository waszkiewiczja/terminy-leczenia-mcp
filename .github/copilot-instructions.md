# Instrukcje projektu

- [x] Określ wymagania: publiczny serwer MCP, świadczenie i województwo, bez kont.
- [x] Przygotuj projekt Node.js i TypeScript.
- [x] Zaimplementuj źródła danych, narzędzia MCP i lokalne ograniczenia nadużyć.
- [x] Zainstaluj zależności oraz zweryfikuj kompilację i testy.
- [x] Uzupełnij dokumentację i konfigurację VS Code.

Przed wdrożeniem publicznym wymagany jest HTTPS oraz skonfigurowany na brzegu limit według rzeczywistego adresu klienta. Limity aplikacji są lokalne dla procesu; na Vercel lokalny limit żądań HTTP jest wyłączony, więc konieczna jest ochrona na brzegu.

Dokumentacja MCP: https://modelcontextprotocol.io/ oraz https://github.com/modelcontextprotocol/typescript-sdk.
