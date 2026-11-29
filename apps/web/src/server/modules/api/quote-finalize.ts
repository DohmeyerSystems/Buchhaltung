import { finalizeQuote, getQuote, loadQuotePdf, quoteToInvoice, setQuoteDecision } from "../rechnungen/index.ts";
import { fail, notFound, validate, type ApiRequest, type ApiResult } from "./http.ts";
import { respondWith as respondWithInvoice } from "./invoices.ts";
import { respondWithQuote } from "./quotes.ts";
import { quoteDecisionSchema, quoteToInvoiceSchema } from "./quotes-schemas.ts";

/*
 * Abschluss eines Angebots über die REST-API (Fork DohmeyerSystems, für die Website von Dohmeyer Systems): festschreiben,
 * PDF abrufen, Antwort des Kunden eintragen und den Rechnungsentwurf daraus anlegen. Jeder Schritt ruft dieselbe Funktion
 * wie der Knopf in Haben, mit denselben Prüfungen; was dort abgelehnt wird, kommt hier als 422 mit derselben Meldung.
 * Abschlags- und Schlussrechnung bleiben der Oberfläche vorbehalten.
 */

const QUOTE_NOT_FOUND = "Angebot nicht gefunden.";
const ALREADY_FINAL = "Das Angebot ist schon festgeschrieben.";
const ALREADY_INVOICED = "Aus dem Angebot ist bereits eine Rechnung entstanden; existingId nennt sie.";

export async function finalizeQuoteHandler(request: ApiRequest): Promise<ApiResult> {
  const id = request.params.id!;
  const found = await getQuote(id);
  if (!found) return notFound(QUOTE_NOT_FOUND);
  if (found.quote.status !== "draft") return fail("conflict", ALREADY_FINAL);
  try {
    await finalizeQuote(request.actor, id);
  } catch (error) {
    // Ein gleichzeitiger Aufruf war schneller; die Sperre des Entwurfs hat ihn gewinnen lassen
    if ((await getQuote(id))?.quote.status !== "draft") return fail("conflict", ALREADY_FINAL);
    throw error;
  }
  return respondWithQuote(id, request);
}

/** Das beim Festschreiben gespeicherte PDF, unverändert; zu einem Entwurf gibt es keins */
export async function quotePdfHandler(request: ApiRequest): Promise<ApiResult> {
  const id = request.params.id!;
  if (!(await getQuote(id))) return notFound(QUOTE_NOT_FOUND);
  const stored = await loadQuotePdf(id);
  if (!stored) return notFound("Das Angebot ist ein Entwurf; das PDF gibt es erst nach dem Festschreiben.");
  return { status: 200, file: { bytes: stored.pdf, mimeType: "application/pdf", filename: stored.filename } };
}

export async function quoteDecisionHandler(request: ApiRequest): Promise<ApiResult> {
  const input = validate(quoteDecisionSchema, request.body);
  if ("failure" in input) return input.failure;
  const id = request.params.id!;
  if (!(await getQuote(id))) return notFound(QUOTE_NOT_FOUND);
  await setQuoteDecision(request.actor, id, input.data.decision, input.data.choices ?? null);
  return respondWithQuote(id, request);
}

/**
 * Rechnungsentwurf über das ganze Angebot, wie „Rechnung erstellen“ in Haben; das Angebot gilt damit als angenommen.
 * Ein zweiter Aufruf legt nichts an, sondern antwortet mit 409 und der vorhandenen Rechnung in existingId: So kann die
 * Website nach einem Abbruch nachsehen, statt eine zweite Rechnung zu erzeugen.
 */
export async function quoteToInvoiceHandler(request: ApiRequest): Promise<ApiResult> {
  const input = validate(quoteToInvoiceSchema, request.body ?? {});
  if ("failure" in input) return input.failure;
  const id = request.params.id!;
  const found = await getQuote(id);
  if (!found) return notFound(QUOTE_NOT_FOUND);
  if (found.quote.invoiceId) return fail("conflict", ALREADY_INVOICED, { existingId: found.quote.invoiceId });
  let invoiceId: string;
  try {
    invoiceId = (await quoteToInvoice(request.actor, id, request.today, null, { choices: input.data.choices ?? null })).id;
  } catch (error) {
    const existing = (await getQuote(id))?.quote.invoiceId;
    if (existing) return fail("conflict", ALREADY_INVOICED, { existingId: existing });
    throw error;
  }
  return respondWithInvoice(invoiceId, request, 201, { Location: `/api/v1/rechnungen/${invoiceId}` });
}
