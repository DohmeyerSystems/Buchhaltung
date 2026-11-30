import { z } from "zod";
import { getInvoice, getQuote, invoiceMailDraft, outgoingMailSchema, quoteMailDraft, sendInvoiceMail, sendQuoteMail } from "../rechnungen/index.ts";
import { MailError } from "../mail/index.ts";
import { fail, notFound, ok, validate, type ApiRequest, type ApiResult } from "./http.ts";
import { INVOICE_NOT_FOUND } from "./invoices.ts";
import { requestSchemas, responseSchemas } from "./schemas.ts";

/*
 * Versand festgeschriebener Angebote und Rechnungen über die REST-API (Fork DohmeyerSystems, für die Website von
 * Dohmeyer Systems). Betreff, Text, Signatur und Anhänge kommen aus der Mail-Vorlage in Haben, genau wie beim Knopf
 * „Per E-Mail senden“ mit unverändertem Vorschlag; die Website gibt höchstens einen Hinweis dazu, etwa den Link zum
 * Annehmen oder Bezahlen. Jeder Versuch steht im Mail-Protokoll, auch ein abgelehnter.
 */

export const sendDocumentSchema = z
  .object({
    to: outgoingMailSchema.shape.to.optional().describe("Empfänger, mehrere mit Komma; fehlt = die E-Mail-Adresse des Kunden aus dem Beleg bzw. Kontakt"),
    hinweis: z
      .string()
      .trim()
      .max(2000)
      .optional()
      .describe("Eigener Absatz vor der Grußformel der Vorlage (ohne Grußformel ans Ende des Texts), z. B. ein Link zum Annehmen oder Bezahlen"),
    copyToMe: z.boolean().optional().describe("Kopie (BCC) an die Absenderadresse aus den Mail-Einstellungen"),
  })
  .strict()
  .register(requestSchemas, { id: "DocumentSend" });

export const documentSentSchema = z
  .object({
    to: z.string().describe("An wen die Mail ging"),
    subject: z.string(),
    attachments: z.array(z.string()).describe("Dateinamen im Anhang"),
  })
  .register(responseSchemas, { id: "DocumentSent" });

/** Grußformeln der Vorlagen in Haben und die üblichen eigenen; davor gehört der Hinweis, nicht unter den Namen */
const CLOSING = /^(mit freundlichen grüßen|freundliche grüße|viele grüße|beste grüße|herzliche grüße|best regards|kind regards|regards|sincerely)\b/im;

/** Hinweis als eigener Absatz vor der Grußformel; hat die Vorlage keine, ans Ende */
export function withHint(body: string, hint: string | undefined): string {
  if (!hint) return body;
  const closing = CLOSING.exec(body);
  if (!closing) return `${body}\n\n${hint}`;
  return `${body.slice(0, closing.index).trimEnd()}\n\n${hint}\n\n${body.slice(closing.index)}`;
}

type Draft = { to: string | null; subject: string; body: string; attachments: string[]; configured: boolean };
type Sender = (
  actor: string,
  id: string,
  mail: { to: string; subject: string; body: string; copyToMe?: boolean },
) => Promise<{ ok: boolean; error: string | null }>;

async function sendWithTemplate(request: ApiRequest, draftFor: (id: string) => Promise<Draft>, sender: Sender): Promise<ApiResult> {
  const input = validate(sendDocumentSchema, request.body ?? {});
  if ("failure" in input) return input.failure;
  const id = request.params.id!;
  const draft = await draftFor(id);
  if (!draft.configured) throw new MailError("In Haben ist kein E-Mail-Zugang eingerichtet (Einstellungen › E-Mail-Versand).");
  const to = input.data.to ?? draft.to;
  if (!to) throw new MailError("Der Kunde hat keine E-Mail-Adresse; bitte to angeben.");
  const body = withHint(draft.body, input.data.hinweis);
  const result = await sender(request.actor, id, { to, subject: draft.subject, body, copyToMe: input.data.copyToMe ?? false });
  if (!result.ok) return fail("unprocessable", `Der Mailserver hat die Mail nicht angenommen: ${result.error ?? "unbekannter Fehler"}`);
  return ok({ to, subject: draft.subject, attachments: draft.attachments });
}

export async function sendQuoteHandler(request: ApiRequest): Promise<ApiResult> {
  if (!(await getQuote(request.params.id!))) return notFound("Angebot nicht gefunden.");
  return sendWithTemplate(request, quoteMailDraft, sendQuoteMail);
}

export async function sendInvoiceHandler(request: ApiRequest): Promise<ApiResult> {
  if (!(await getInvoice(request.params.id!))) return notFound(INVOICE_NOT_FOUND);
  return sendWithTemplate(request, invoiceMailDraft, sendInvoiceMail);
}
