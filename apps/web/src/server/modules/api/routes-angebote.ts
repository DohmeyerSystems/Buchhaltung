import { sendQuoteHandler } from "./beleg-versand.ts";
import { finalizeQuoteHandler, quoteDecisionHandler, quotePdfHandler, quoteToInvoiceHandler } from "./quote-finalize.ts";
import { createQuoteHandler, deleteQuoteHandler, getQuoteHandler, listQuotesHandler, updateQuoteHandler } from "./quotes.ts";
import { quoteQuerySchema } from "./quotes-schemas.ts";
import type { ApiRoute } from "./routes.ts";

/** Endpunkte unter /angebote; routes.ts reiht sie hinter die Rechnungen ein */
export const QUOTE_ROUTES: ApiRoute[] = [
  {
    method: "GET",
    path: "/angebote",
    scope: "angebote:lesen",
    tag: "Angebote",
    summary: "Angebote auflisten",
    description: "Entwürfe zuerst, dann nach Nummer absteigend. Mit number das Angebot zu einer Nummer finden, etwa um sie an einem Auftrag zu prüfen.",
    query: quoteQuerySchema,
    responses: { 200: { schema: "QuoteList", description: "Eine Seite Angebote" } },
    handler: listQuotesHandler,
  },
  {
    method: "POST",
    path: "/angebote",
    scope: "angebote:entwuerfe",
    tag: "Angebote",
    summary: "Angebotsentwurf anlegen",
    description:
      "Legt einen Entwurf an; festgeschrieben und versendet wird in Haben. Nicht angegebene Felder nehmen die Vorgaben eines neuen Angebots in Haben: " +
      "Gültigkeit ab dem Angebotsdatum, Kopf- und Fußtext aus den Standard-Textbausteinen, Steuer aus den Firmendaten, die Sprache die des Kontakts; " +
      "dazu die Standardanhänge. Jeder Aufruf legt einen Entwurf an.",
    requestBody: "QuoteDraftCreate",
    responses: { 201: { schema: "Quote", description: "Entwurf angelegt; Location zeigt auf ihn" } },
    errors: { 422: "Den Kontakt gibt es nicht, oder er ist kein Kunde" },
    handler: createQuoteHandler,
  },
  {
    method: "GET",
    path: "/angebote/{id}",
    scope: "angebote:lesen",
    tag: "Angebote",
    summary: "Angebot lesen",
    description: "Entwürfe und festgeschriebene Angebote, mit Positionen, der Antwort des Kunden und der Rechnung, die daraus entstanden ist.",
    responses: { 200: { schema: "Quote", description: "Das Angebot" } },
    handler: getQuoteHandler,
  },
  {
    method: "PATCH",
    path: "/angebote/{id}",
    scope: "angebote:entwuerfe",
    tag: "Angebote",
    summary: "Angebotsentwurf ändern",
    description:
      "Nur solange Entwurf. Nur die genannten Felder ändern sich; lines ersetzt alle Positionen samt ihren Rabatten. Gesamtrabatt und Zahlungsplan " +
      "aus Haben bleiben; wechselt der Kunde, entfällt der Ansprechpartner.",
    requestBody: "QuoteDraftPatch",
    responses: { 200: { schema: "Quote", description: "Der geänderte Entwurf" } },
    errors: {
      409: "Das Angebot ist festgeschrieben, oder Gesamtrabatt bzw. Zahlungsplan aus Haben passen nicht zu den neuen Positionen",
      422: "Den Kontakt gibt es nicht, oder er ist kein Kunde",
    },
    handler: updateQuoteHandler,
  },
  {
    method: "DELETE",
    path: "/angebote/{id}",
    scope: "angebote:entwuerfe",
    tag: "Angebote",
    summary: "Angebotsentwurf löschen",
    description: "Nur solange Entwurf, mit seinen Anhängen.",
    responses: { 204: { schema: null, description: "Gelöscht" } },
    errors: { 409: "Das Angebot ist festgeschrieben" },
    handler: deleteQuoteHandler,
  },
  {
    method: "POST",
    path: "/angebote/{id}/festschreiben",
    scope: "angebote:festschreiben",
    tag: "Angebote",
    summary: "Angebotsentwurf festschreiben",
    description:
      "Wie der Knopf in Haben: dieselben Prüfungen, dann Nummer und PDF, danach unveränderlich. Versendet wird nichts; das PDF " +
      "kommt über GET /angebote/{id}/pdf. Body leer. Fork DohmeyerSystems, nicht in Haben selbst.",
    optionalBody: true,
    responses: { 200: { schema: "Quote", description: "Das festgeschriebene Angebot mit Nummer" } },
    errors: {
      409: "Das Angebot ist schon festgeschrieben, auch wenn zwei Aufrufe gleichzeitig kamen; es entsteht nie eine zweite Nummer",
      422: "Noch nicht bereit, z. B. ohne Kunde oder mit unvollständigen Firmendaten; die Meldung nennt die Gründe",
    },
    handler: finalizeQuoteHandler,
  },
  {
    method: "GET",
    path: "/angebote/{id}/pdf",
    scope: "angebote:lesen",
    tag: "Angebote",
    summary: "PDF eines festgeschriebenen Angebots",
    description: "Das beim Festschreiben gespeicherte PDF, unverändert, als Download. Zu einem Entwurf 404.",
    responses: { 200: { schema: null, media: "application/pdf", description: "Das PDF" } },
    handler: quotePdfHandler,
  },
  {
    method: "POST",
    path: "/angebote/{id}/entscheidung",
    scope: "angebote:festschreiben",
    tag: "Angebote",
    summary: "Antwort des Kunden eintragen",
    description:
      "Wie Angenommen und Abgelehnt in Haben, nur für festgeschriebene Angebote ohne Rechnung; decision null nimmt die Antwort " +
      "zurück. Mit choices die gewählten optionalen und alternativen Positionen. Fork DohmeyerSystems.",
    requestBody: "QuoteDecision",
    responses: { 200: { schema: "Quote", description: "Das Angebot mit der Antwort" } },
    errors: { 422: "Das Angebot ist ein Entwurf, oder aus ihm ist schon eine Rechnung entstanden" },
    handler: quoteDecisionHandler,
  },
  {
    method: "POST",
    path: "/angebote/{id}/rechnung",
    scope: "angebote:festschreiben",
    tag: "Angebote",
    summary: "Rechnungsentwurf aus dem Angebot anlegen",
    description:
      "Wie Rechnung erstellen in Haben: Kunde, Positionen, Leistungszeitraum und Umsatzsteuer aus dem Angebot, Datum heute; das " +
      "Angebot gilt damit als angenommen. Festgeschrieben wird die Rechnung mit POST /rechnungen/{id}/festschreiben. " +
      "Abschlags- und Schlussrechnungen nur in Haben. Body leer oder mit choices. Fork DohmeyerSystems.",
    requestBody: "QuoteToInvoice",
    optionalBody: true,
    responses: { 201: { schema: "Invoice", description: "Rechnungsentwurf angelegt; Location zeigt auf ihn" } },
    errors: {
      409: "Aus dem Angebot ist schon eine Rechnung entstanden; existingId nennt sie",
      422: "Das Angebot ist ein Entwurf oder als abgelehnt markiert",
    },
    handler: quoteToInvoiceHandler,
  },
  {
    method: "POST",
    path: "/angebote/{id}/versenden",
    scope: "angebote:versenden",
    tag: "Angebote",
    summary: "Festgeschriebenes Angebot per E-Mail senden",
    description:
      "Wie Per E-Mail senden in Haben mit dem Vorschlag aus der Mail-Vorlage: Betreff, Text und Signatur der Vorlage, das PDF im " +
      "Anhang, an die E-Mail-Adresse des Kunden. hinweis steht als eigener Absatz vor der Grußformel, etwa ein Link zum Annehmen. " +
      "Jeder Aufruf sendet eine Mail und steht im Mail-Protokoll. Body leer oder DocumentSend. Fork DohmeyerSystems.",
    requestBody: "DocumentSend",
    optionalBody: true,
    responses: { 200: { schema: "DocumentSent", description: "Die Mail ist beim Mailserver angenommen" } },
    errors: {
      422: "Entwurf, kein E-Mail-Zugang eingerichtet, keine Empfängeradresse oder der Mailserver hat abgelehnt; die Meldung nennt den Grund",
    },
    handler: sendQuoteHandler,
  },
];
