# NFZ Treatment Waiting Times — MCP Server

[Terminy Leczenia NFZ](https://terminy-leczenia-nfz.pl/) is a Polish search service for appointments, examinations, and procedures covered by the National Health Fund (NFZ). It helps users compare waiting-time information across healthcare facilities and Polish provinces using data from the NFZ and, for selected services, the e-Health Centre's (CeZ) central e-registration system.

This **Model Context Protocol (MCP)** server makes waiting-time information searchable by AI assistants and other MCP clients. It is read-only and requires no account or API key.

Neither the website nor the MCP server is an official NFZ or CeZ service. They do not book appointments. The information may be incomplete or out of date; always confirm availability and appointment dates directly with the healthcare facility.

## Connect to the MCP server

Public server URL: **https://terminy-leczenia-mcp.vercel.app/mcp**

Add this URL to a client that supports MCP Streamable HTTP. For example, use the following remote server configuration in VS Code's `.vscode/mcp.json`:

```json
{
	"servers": {
		"terminy-leczenia-nfz": {
			"type": "http",
			"url": "https://terminy-leczenia-mcp.vercel.app/mcp"
		}
	}
}
```

Once connected, you can ask your assistant, for example: “Find waiting-time information for a cardiology clinic in the Mazowieckie province.”

## Tools

1. `list_provinces` — list Poland's provinces and their two-digit NFZ branch codes.
2. `search_services` — search for up to 50 services by part of their name. The NFZ service catalog comes from the website above, while a list of 13 CeZ specialties is built in. The catalog is cached for one hour per instance; if it is unavailable, the tool returns an error.
3. `search_queues` — search waiting lists for one service and province. The `service` parameter should contain the exact name returned by `search_services`; `province` should contain the Polish province name or its NFZ code.

For example, search for `kardiolog` using `search_services`, select the exact service name `PORADNIA KARDIOLOGICZNA`, and pass it to `search_queues` with province `07` or `mazowieckie`. CeZ source matching requires an exact name from the catalog; any other phrase is sent to NFZ as a text search.

## Important limitations

- The server searches only the **stable case** category. The appropriate medical staff determine a patient's medical category.
- At most the first page from each applicable source is returned: up to 25 NFZ records and one CeZ page.
- `sources` reports the status and `hasMore` for each source. `partial: true` indicates additional pages or a source error. `allSourcesFailed: true` means every source request failed and is a tool error; it does not mean there are no appointments.
- NFZ returns `pcus` as an estimated waiting time, not necessarily a date; CeZ may return `estimatedDate`. Results include the source and available update dates.
- Search queries may reveal health information. The MCP client, its provider, and the infrastructure handling the connection may process this data.