import nodemailer from "nodemailer";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

/*
 * Versand festgeschriebener Angebote und Rechnungen über die REST-API (Fork DohmeyerSystems): Mail aus der Vorlage in
 * Haben, mit PDF, an den Kunden, mit dem Hinweis der Website hinter dem Text.
 */
type Sent = { to: string; bcc?: string; subject: string; text: string; attachments?: { filename: string }[] };

describe.skipIf(!testDatabaseUrl)("REST-API: Angebote und Rechnungen versenden (Postgres)", () => {
  let api: typeof import("./index.ts");
  let mcp: typeof import("../mcp/index.ts");
  let mcpServer: typeof import("../mcp/server.ts");
  let mail: typeof import("../mail/mail.ts");
  let sql: postgres.Sql;
  const actor = "test-user";
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" }).format(new Date());
  const sent: Sent[] = [];
  let mailFails = false;

  const settings = {
    host: "smtp.example.com",
    port: 465,
    secure: true,
    username: "max",
    password: "geheim",
    fromAddress: "rechnung@testfirma.example",
    reminderTo: "max@testfirma.example",
    remindersEnabled: false,
    reminderDays: [],
  };

  beforeAll(async () => {
    sql = await setupTestDb();
    await sql`insert into "user"(id,name,email,role) values (${actor}, 'Testinhaber', 'inhaber@example.de', 'inhaber')`;
    api = await import("./index.ts");
    mcp = await import("../mcp/index.ts");
    mcpServer = await import("../mcp/server.ts");
    mail = await import("../mail/mail.ts");
    mail.setMailTransportForTests(() => {
      const transport = nodemailer.createTransport({ jsonTransport: true });
      return {
        sendMail: async (message: Sent) => {
          if (mailFails) throw new Error("Postfach voll");
          sent.push(message);
          return transport.sendMail(message);
        },
      } as unknown as ReturnType<typeof nodemailer.createTransport>;
    });
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    sent.length = 0;
    mailFails = false;
    mcpServer.resetRateLimitForTests();
    await leeren(sql)`truncate mail_log, mail_settings, mcp_calls, mcp_tokens, quote_lines, quotes, quote_number_counters, journal_lines,
      journal_entries, invoice_lines, invoice_taxes, invoices, invoice_number_counters, contact_versions, contacts, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, steuernummer, ust_id, bundesland, iban, bic, bank)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '198/113/10010', 'DE123456789', 'BY',
              'DE89370400440532013000', 'COBADEFFXXX', 'Commerzbank')`;
    await mail.saveMailSettings(actor, settings);
  });

  type Scope = import("../mcp/index.ts").TokenScope;
  type Json = Record<string, unknown> & { error?: { code: string; message: string } };

  async function token(scopes: Scope[]) {
    await mcp.setMcpEnabled(actor, true);
    return (await mcp.createMcpToken({ name: "Website", days: 30, scopes }, new Date(), actor)).token;
  }

  async function call(tokenValue: string, method: string, path: string, body?: unknown) {
    const response = await api.handleApiRequest(
      new Request(`http://localhost:3000/api/v1${path}`, {
        method,
        headers: { Authorization: `Bearer ${tokenValue}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    const text = await response.text();
    return { status: response.status, json: text ? (JSON.parse(text) as Json) : null };
  }

  const kunde = { name: "Projektkunde Max Muster", strasse: "Lindenweg 3", plz: "10115", ort: "Berlin", email: "max@example.com" };
  const SCOPES: Scope[] = ["kontakte:schreiben", "angebote:festschreiben", "rechnungen:festschreiben", "angebote:versenden", "rechnungen:versenden"];

  /** Festgeschriebenes Angebot, wie es die Website anlegt; mit rechnung auch die festgeschriebene Rechnung daraus */
  async function belege(t: string, contact = kunde) {
    const contactId = (await call(t, "POST", "/kontakte", contact)).json!.id as string;
    const quote = await call(t, "POST", "/angebote", {
      contactId,
      issueDate: today,
      lines: [{ description: "Webentwicklung Shop", quantity: 1000, unit: "Psch.", unitPrice: 150_000, taxRate: 1900 }],
    });
    const quoteId = quote.json!.id as string;
    expect((await call(t, "POST", `/angebote/${quoteId}/festschreiben`)).status).toBe(200);
    return quoteId;
  }

  async function rechnungAus(t: string, quoteId: string) {
    const invoiceId = (await call(t, "POST", `/angebote/${quoteId}/rechnung`)).json!.id as string;
    expect((await call(t, "POST", `/rechnungen/${invoiceId}/festschreiben`)).status).toBe(200);
    return invoiceId;
  }

  describe("withHint", () => {
    it("setzt den Hinweis vor die Grußformel, ohne Grußformel ans Ende, ohne Hinweis nichts", async () => {
      const { withHint } = await import("./beleg-versand.ts");
      expect(withHint("Guten Tag,\n\nanbei.\n\nViele Grüße\nMax", "Link")).toBe("Guten Tag,\n\nanbei.\n\nLink\n\nViele Grüße\nMax");
      expect(withHint("Dear Sir,\n\nattached.\n\nKind regards\nMax", "Link")).toBe("Dear Sir,\n\nattached.\n\nLink\n\nKind regards\nMax");
      expect(withHint("Anbei das Angebot.", "Link")).toBe("Anbei das Angebot.\n\nLink");
      expect(withHint("Anbei.", undefined)).toBe("Anbei.");
    });
  });

  describe("POST /angebote/{id}/versenden", () => {
    it("sendet die Vorlage mit PDF an den Kunden, den Hinweis vor der Grußformel, und protokolliert", async () => {
      const t = await token(SCOPES);
      const id = await belege(t);
      const hinweis = "Annehmen: https://dohmeyer-systems.de/dashboard/orders";
      const response = await call(t, "POST", `/angebote/${id}/versenden`, { hinweis });
      expect(response.status).toBe(200);
      expect(response.json).toMatchObject({ to: "max@example.com", attachments: [expect.stringMatching(/^Angebot-.+\.pdf$/)] });
      expect(sent).toHaveLength(1);
      const [message] = sent;
      expect(message!.to).toBe("max@example.com");
      expect(message!.subject).toBe(response.json!.subject);
      expect(message!.attachments!.map((a) => a.filename)).toEqual(response.json!.attachments);
      const text = message!.text;
      expect(text).toMatch(/Rückfragen[\s\S]*Annehmen: https:[\s\S]*Mit freundlichen Grüßen\nTestfirma$/);
      const [log] = await sql`select kind, recipient, ok, quote_id from mail_log`;
      expect(log).toMatchObject({ kind: "angebot", recipient: "max@example.com", ok: true, quote_id: id });
    });

    it("geht ohne Body an die Adresse des Kunden; to ersetzt sie", async () => {
      const t = await token(SCOPES);
      const id = await belege(t);
      expect((await call(t, "POST", `/angebote/${id}/versenden`)).status).toBe(200);
      expect((await call(t, "POST", `/angebote/${id}/versenden`, { to: "einkauf@example.com" })).json).toMatchObject({ to: "einkauf@example.com" });
      expect(sent.map((m) => m.to)).toEqual(["max@example.com", "einkauf@example.com"]);
    });

    it("nennt mit 422 den Grund: Entwurf, kein Mail-Zugang, keine Adresse, Mailserver lehnt ab", async () => {
      const t = await token(SCOPES);
      const contactId = (await call(t, "POST", "/kontakte", kunde)).json!.id as string;
      const draft = await call(t, "POST", "/angebote", {
        contactId,
        issueDate: today,
        lines: [{ description: "Beratung", quantity: 1000, unit: "Std.", unitPrice: 10_000, taxRate: 1900 }],
      });
      const entwurf = await call(t, "POST", `/angebote/${draft.json!.id}/versenden`);
      expect(entwurf.status).toBe(422);
      expect(entwurf.json!.error!.message).toMatch(/festgeschrieben/);

      const ohneAdresse = await belege(t, { ...kunde, email: "" });
      const keineAdresse = await call(t, "POST", `/angebote/${ohneAdresse}/versenden`);
      expect(keineAdresse.status).toBe(422);
      expect(keineAdresse.json!.error!.message).toMatch(/keine E-Mail-Adresse/);

      const id = await belege(t);
      mailFails = true;
      const abgelehnt = await call(t, "POST", `/angebote/${id}/versenden`);
      expect(abgelehnt.status).toBe(422);
      expect(abgelehnt.json!.error!.message).toMatch(/Postfach voll/);
      expect(await sql`select ok from mail_log`).toEqual([{ ok: false }]);

      await leeren(sql)`truncate mail_settings`;
      const ohneZugang = await call(t, "POST", `/angebote/${id}/versenden`);
      expect(ohneZugang.status).toBe(422);
      expect(ohneZugang.json!.error!.message).toMatch(/kein E-Mail-Zugang/);
    });

    it("prüft Empfänger und Felder mit 400, unbekannte Angebote mit 404", async () => {
      const t = await token(SCOPES);
      const id = await belege(t);
      expect((await call(t, "POST", `/angebote/${id}/versenden`, { to: "keine-adresse" })).status).toBe(400);
      expect((await call(t, "POST", `/angebote/${id}/versenden`, { betreff: "x" })).status).toBe(400);
      expect((await call(t, "POST", "/angebote/00000000-0000-4000-8000-000000000000/versenden")).status).toBe(404);
      expect(sent).toHaveLength(0);
    });

    it("verlangt angebote:versenden; angebote:festschreiben versendet nicht", async () => {
      const t = await token(SCOPES);
      const id = await belege(t);
      const ohne = await token(["angebote:festschreiben"]);
      const denied = await call(ohne, "POST", `/angebote/${id}/versenden`);
      expect(denied.status).toBe(403);
      expect(denied.json!.error!.message).toMatch(/angebote:versenden/);
      expect(sent).toHaveLength(0);
    });
  });

  describe("POST /rechnungen/{id}/versenden", () => {
    it("sendet die festgeschriebene Rechnung mit PDF und Zahlungslink an den Kunden", async () => {
      const t = await token(SCOPES);
      const invoiceId = await rechnungAus(t, await belege(t));
      const hinweis = "Jetzt bezahlen: https://dohmeyer-systems.de/checkout?invoice=1";
      const response = await call(t, "POST", `/rechnungen/${invoiceId}/versenden`, { hinweis });
      expect(response.status).toBe(200);
      expect(response.json).toMatchObject({ to: "max@example.com", attachments: [expect.stringMatching(/^Rechnung-.+\.pdf$/)] });
      expect(sent[0]!.text).toContain(hinweis);
      const [log] = await sql`select kind, ok, invoice_id from mail_log`;
      expect(log).toMatchObject({ kind: "rechnung", ok: true, invoice_id: invoiceId });
    });

    it("versendet keinen Entwurf und verlangt rechnungen:versenden", async () => {
      const t = await token(SCOPES);
      const quoteId = await belege(t);
      const draftId = (await call(t, "POST", `/angebote/${quoteId}/rechnung`)).json!.id as string;
      const entwurf = await call(t, "POST", `/rechnungen/${draftId}/versenden`);
      expect(entwurf.status).toBe(422);
      expect(entwurf.json!.error!.message).toMatch(/festgeschrieben/);
      const ohne = await token(["rechnungen:festschreiben"]);
      expect((await call(ohne, "POST", `/rechnungen/${draftId}/versenden`)).status).toBe(403);
      expect((await call(t, "POST", "/rechnungen/00000000-0000-4000-8000-000000000000/versenden")).status).toBe(404);
      expect(sent).toHaveLength(0);
    });
  });
});
