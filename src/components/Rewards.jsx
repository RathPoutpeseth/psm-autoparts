import React, { useState, useEffect, useCallback } from "react";
import { Gift, Plus, Trash2, Check, X, Pencil, Search } from "lucide-react";
import { supabase } from "../supabaseClient";
import { COLORS, Card, SectionHeader, Th, Td, Btn, Input, Select, Field } from "../ui";

const emptyTier = { id: null, name: "", min_liters: "", gift: "" };
const fmtL = (n) => `${Number(n || 0).toLocaleString(undefined, { maximumFractionDigits: 1 })} L`;
const dateOf = (ts) => (ts ? String(ts).slice(0, 10) : "");
const SOURCE = { customer: "Customer claim", staff: "Given by staff", "year-end": "Year-end award" };

// Oil rewards work like a points wallet:
//  - every PAID oil order adds liters to the customer's balance (they never expire)
//  - the owner creates tiers (name, liters needed, gift)
//  - a customer taps Claim in the portal: that tier's liters come off their balance
//    (anything extra carries over) and staff hand over the gift
//  - at the end of a year the owner can auto-award each customer their highest tier
export default function Rewards({ customers, role, myEmail }) {
  const [tiers, setTiers] = useState([]);
  const [claims, setClaims] = useState([]);
  const [balances, setBalances] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [notice, setNotice] = useState("");
  const [query, setQuery] = useState("");
  const [form, setForm] = useState(emptyTier);
  const [formError, setFormError] = useState("");
  const [busy, setBusy] = useState(false);
  const isOwner = role === "owner";

  const load = useCallback(async () => {
    const [t, c, b] = await Promise.all([
      supabase.from("reward_tiers").select("*").order("min_liters"),
      supabase.from("reward_claims").select("*").order("requested_at", { ascending: false }),
      supabase.rpc("oil_balances"),
    ]);
    const err = t.error || c.error || b.error;
    if (err) {
      setLoadError(err.message || "Could not load rewards.");
      setLoading(false);
      return;
    }
    setLoadError("");
    setTiers(t.data || []);
    setClaims(c.data || []);
    setBalances(b.data || []);
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const customerName = (id) => customers.find((c) => c.id === id)?.name || "(deleted customer)";

  async function saveTier() {
    setFormError("");
    const name = form.name.trim();
    const min = Number(form.min_liters);
    if (!name || !(min > 0)) {
      setFormError("Give the tier a name and the number of liters needed to reach it.");
      return;
    }
    setBusy(true);
    const row = { name, min_liters: min, gift: form.gift.trim() };
    const { error } = form.id
      ? await supabase.from("reward_tiers").update(row).eq("id", form.id)
      : await supabase.from("reward_tiers").insert(row);
    setBusy(false);
    if (error) {
      setFormError(error.message);
      return;
    }
    setForm(emptyTier);
    load();
  }

  async function toggleTier(id, active) {
    await supabase.from("reward_tiers").update({ active }).eq("id", id);
    load();
  }

  async function removeTier(tier) {
    if (!window.confirm(`Delete the "${tier.name}" tier? Gifts already given stay on record.`)) return;
    await supabase.from("reward_tiers").delete().eq("id", tier.id);
    load();
  }

  // Staff give a gift right away (customer asked in person). Takes the liters off.
  async function giveGift(customerId, tier) {
    setNotice("");
    const { error } = await supabase.rpc("staff_give_reward", { p_customer: customerId, p_tier: tier.id });
    if (error) {
      alert("Couldn't save: " + error.message);
      return;
    }
    load();
  }

  // Staff answer a customer's claim: hand the gift over, or decline (liters go back).
  async function resolveClaim(claim, status) {
    if (status === "declined" && !window.confirm(`Decline this claim? ${fmtL(claim.liters_spent)} go back to ${customerName(claim.customer_id)}.`)) return;
    setNotice("");
    const { error } = await supabase.rpc("resolve_reward_claim", { p_claim: claim.id, p_status: status });
    if (error) {
      alert("Couldn't save: " + error.message);
      return;
    }
    load();
  }

  // Undo: removes the claim, so the liters go back to the customer.
  async function undoClaim(claim) {
    const returns = claim.status === "given" ? ` ${fmtL(claim.liters_spent)} go back to ${customerName(claim.customer_id)}.` : "";
    if (!window.confirm(`Remove this record?${returns}`)) return;
    await supabase.from("reward_claims").delete().eq("id", claim.id);
    load();
  }

  const activeTiers = tiers.filter((t) => t.active);
  const highestReached = (balance) => [...activeTiers].reverse().find((t) => balance >= Number(t.min_liters));

  // Year-end auto-award: each customer with enough liters gets their highest tier.
  async function yearEnd() {
    setNotice("");
    const winners = balances
      .map((b) => ({ name: customerName(b.customer_id), tier: highestReached(Number(b.balance)) }))
      .filter((w) => w.tier);
    if (winners.length === 0) {
      setNotice("Nobody has enough liters for a reward yet, so nothing was awarded.");
      return;
    }
    const list = winners.map((w) => `• ${w.name}: ${w.tier.name}${w.tier.gift ? " (" + w.tier.gift + ")" : ""}`).join("\n");
    if (!window.confirm(`Award these now? Each reward uses that tier's liters from the customer's balance.\n\n${list}`)) return;
    setBusy(true);
    const { data, error } = await supabase.rpc("award_year_end");
    setBusy(false);
    if (error) {
      alert("Couldn't award: " + error.message);
      return;
    }
    setNotice(`Awarded ${data?.length || 0} reward${data?.length === 1 ? "" : "s"}. They are listed under "Waiting for you" so you can hand the gifts over.`);
    load();
  }

  const q = query.trim().toLowerCase();
  const pending = claims.filter((c) => c.status === "pending");
  const history = claims.filter((c) => c.status !== "pending").slice(0, 30);

  const rows = balances
    .map((b) => {
      const balance = Number(b.balance);
      return {
        id: b.customer_id,
        name: customerName(b.customer_id),
        earned: Number(b.earned),
        spent: Number(b.spent),
        balance,
        bottles: Number(b.bottles),
        eligible: activeTiers.filter((t) => balance >= Number(t.min_liters)),
        next: activeTiers.find((t) => balance < Number(t.min_liters)),
      };
    })
    .filter((r) => !q || r.name.toLowerCase().includes(q))
    .sort((a, b) => b.balance - a.balance);

  return (
    <div>
      <SectionHeader
        icon={Gift}
        title="Oil Rewards"
        subtitle={`Paid oil adds liters. Claiming a gift uses that tier's liters${pending.length > 0 ? ` · ${pending.length} claim${pending.length === 1 ? "" : "s"} waiting` : ""}`}
        right={
          <div style={{ position: "relative" }} className="grow-mobile">
            <Search size={14} color={COLORS.textMuted} style={{ position: "absolute", left: 8, top: 9 }} />
            <Input placeholder="Search customers…" value={query} onChange={(e) => setQuery(e.target.value)} style={{ paddingLeft: 28, width: 220 }} />
          </div>
        }
      />

      {loadError && (
        <Card style={{ padding: 16, marginBottom: 16, borderLeft: `4px solid ${COLORS.red}` }}>
          <div style={{ fontWeight: 600, marginBottom: 4 }}>Rewards aren't set up in the database yet.</div>
          <div style={{ fontSize: 12.5, color: COLORS.textMuted }}>
            Open the file <b>supabase-add-oil-rewards.sql</b>, paste it into Supabase (SQL Editor), run it once, then refresh this page.
            <div style={{ marginTop: 6 }}>Details: {loadError}</div>
          </div>
        </Card>
      )}

      {notice && (
        <Card style={{ padding: 12, marginBottom: 16, borderLeft: `4px solid ${COLORS.green}`, fontSize: 13 }}>{notice}</Card>
      )}

      {!loadError && pending.length > 0 && (
        <Card style={{ overflow: "auto", marginBottom: 16, borderLeft: `4px solid ${COLORS.amber}` }} className="stack-table">
          <div style={{ padding: "12px 12px 0", fontSize: 12, color: COLORS.textMuted, textTransform: "uppercase", letterSpacing: "0.06em" }}>
            Waiting for you: hand over the gift, then tick it off
          </div>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr><Th>Customer</Th><Th>Gift</Th><Th>Liters used</Th><Th>From</Th><Th></Th></tr></thead>
            <tbody>
              {pending.map((c) => (
                <tr key={c.id}>
                  <Td label="Customer" style={{ fontWeight: 600 }}>{customerName(c.customer_id)}</Td>
                  <Td label="Gift"><b style={{ color: COLORS.amber }}>{c.tier_name}</b>{c.gift ? ` · ${c.gift}` : ""}</Td>
                  <Td mono label="Liters used">{fmtL(c.liters_spent)}</Td>
                  <Td label="From" style={{ color: COLORS.textMuted }}>{SOURCE[c.source] || c.source} · {dateOf(c.requested_at)}</Td>
                  <Td>
                    <div style={{ display: "flex", gap: 6 }} className="row-actions">
                      <Btn small kind="primary" onClick={() => resolveClaim(c, "given")}><Check size={12} /> Gift handed over</Btn>
                      <Btn small kind="danger" onClick={() => resolveClaim(c, "declined")}><X size={12} /> Decline</Btn>
                    </div>
                  </Td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}

      {!loadError && isOwner && (
        <Card style={{ padding: 16, marginBottom: 16 }}>
          <div style={{ fontSize: 12, color: COLORS.textMuted, textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 10 }}>
            {form.id ? "Edit tier" : "Create a reward tier"}
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 10 }} className="form-grid-4">
            <Field label="Tier name"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Silver" /></Field>
            <Field label="Liters needed"><Input type="number" min="0" step="0.5" value={form.min_liters} onChange={(e) => setForm({ ...form, min_liters: e.target.value })} placeholder="300" /></Field>
            <Field label="Gift" wide><Input value={form.gift} onChange={(e) => setForm({ ...form, gift: e.target.value })} placeholder="Branded T-shirt" /></Field>
          </div>
          {formError && <div style={{ color: COLORS.red, fontSize: 12.5, marginTop: 10 }}>{formError}</div>}
          <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
            <Btn kind="primary" disabled={busy} onClick={saveTier}>
              {form.id ? <><Check size={14} /> Save Tier</> : <><Plus size={14} /> Add Tier</>}
            </Btn>
            {form.id && <Btn kind="ghost" onClick={() => { setForm(emptyTier); setFormError(""); }}><X size={14} /> Cancel</Btn>}
          </div>
        </Card>
      )}

      {!loadError && (
        <Card style={{ overflow: "auto", marginBottom: 16 }} className="stack-table">
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr><Th>Tier</Th><Th>Liters needed</Th><Th>Gift</Th><Th>Status</Th>{isOwner && <Th></Th>}</tr></thead>
            <tbody>
              {tiers.map((t) => (
                <tr key={t.id}>
                  <Td label="Tier" style={{ fontWeight: 700, color: COLORS.amber }}>{t.name}</Td>
                  <Td mono label="Liters needed">{fmtL(t.min_liters)}</Td>
                  <Td label="Gift">{t.gift || <span style={{ color: COLORS.textMuted }}>—</span>}</Td>
                  <Td label="Status">
                    {isOwner ? (
                      <Select value={t.active ? "yes" : "no"} onChange={(e) => toggleTier(t.id, e.target.value === "yes")} style={{ width: 90 }}>
                        <option value="yes">Active</option>
                        <option value="no">Off</option>
                      </Select>
                    ) : (t.active ? "Active" : "Off")}
                  </Td>
                  {isOwner && (
                    <Td>
                      <div style={{ display: "flex", gap: 6 }} className="row-actions">
                        <Btn small kind="ghost" onClick={() => { setForm({ id: t.id, name: t.name, min_liters: String(t.min_liters), gift: t.gift || "" }); setFormError(""); window.scrollTo({ top: 0, behavior: "smooth" }); }}><Pencil size={12} /></Btn>
                        <Btn small kind="danger" onClick={() => removeTier(t)}><Trash2 size={12} /></Btn>
                      </div>
                    </Td>
                  )}
                </tr>
              ))}
              {tiers.length === 0 && (
                <tr><Td style={{ color: COLORS.textMuted }}>{isOwner ? "No tiers yet. Create your first one above." : "The owner hasn't created any reward tiers yet."}</Td></tr>
              )}
            </tbody>
          </table>
        </Card>
      )}

      {!loadError && isOwner && (
        <Card style={{ padding: 16, marginBottom: 16 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            <div style={{ flex: "1 1 300px" }}>
              <div style={{ fontSize: 12, color: COLORS.textMuted, textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 4 }}>Year-end auto-award</div>
              <div style={{ fontSize: 12.5, color: COLORS.textMuted }}>
                Liters never expire. At the end of the year you can reward everyone automatically: each customer gets one gift for the
                highest tier their balance reaches, and that tier's liters are taken off. You'll see a list to confirm first.
              </div>
            </div>
            <Btn kind="primary" disabled={busy} onClick={yearEnd}><Gift size={14} /> Award everyone now</Btn>
          </div>
        </Card>
      )}

      {!loadError && (
        <Card style={{ overflow: "auto", marginBottom: 16 }} className="stack-table">
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr><Th>Customer</Th><Th>Oil bought</Th><Th>Used for gifts</Th><Th>Balance</Th><Th>Next tier</Th><Th>Give now</Th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <Td label="Customer" style={{ fontWeight: 600 }}>{r.name}</Td>
                  <Td mono label="Oil bought">{fmtL(r.earned)}</Td>
                  <Td mono label="Used for gifts" style={{ color: COLORS.textMuted }}>{fmtL(r.spent)}</Td>
                  <Td mono label="Balance" style={{ color: COLORS.amber, fontWeight: 700 }}>{fmtL(r.balance)}</Td>
                  <Td label="Next tier" style={{ color: COLORS.textMuted }}>
                    {r.next ? `${r.next.name} (${fmtL(Number(r.next.min_liters) - r.balance)} more)` : activeTiers.length ? "Top tier reached" : "—"}
                  </Td>
                  <Td label="Give now">
                    <div style={{ display: "flex", flexDirection: "column", gap: 6, alignItems: "stretch" }}>
                      {r.eligible.map((t) => (
                        <Btn key={t.id} small kind="ghost" onClick={() => giveGift(r.id, t)} title={`Uses ${fmtL(t.min_liters)} from the balance`}>
                          <Gift size={12} /> {t.name}{t.gift ? `: ${t.gift}` : ""}
                        </Btn>
                      ))}
                      {r.eligible.length === 0 && <span style={{ color: COLORS.textMuted, fontSize: 12.5 }}>No tier reached yet</span>}
                    </div>
                  </Td>
                </tr>
              ))}
              {!loading && rows.length === 0 && (
                <tr>
                  <Td style={{ color: COLORS.textMuted }}>
                    {q ? `No customers match "${query}".` : "No paid oil orders yet. Oil is any part with a bottle size set in Inventory, and an order counts once it is marked Paid."}
                  </Td>
                </tr>
              )}
            </tbody>
          </table>
        </Card>
      )}

      {!loadError && history.length > 0 && (
        <Card style={{ overflow: "auto" }} className="stack-table">
          <div style={{ padding: "12px 12px 0", fontSize: 12, color: COLORS.textMuted, textTransform: "uppercase", letterSpacing: "0.06em" }}>
            Recent gifts
          </div>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr><Th>Date</Th><Th>Customer</Th><Th>Gift</Th><Th>Liters used</Th><Th>Result</Th><Th></Th></tr></thead>
            <tbody>
              {history.map((c) => (
                <tr key={c.id}>
                  <Td mono label="Date">{dateOf(c.resolved_at || c.requested_at)}</Td>
                  <Td label="Customer">{customerName(c.customer_id)}</Td>
                  <Td label="Gift"><b>{c.tier_name}</b>{c.gift ? ` · ${c.gift}` : ""}</Td>
                  <Td mono label="Liters used">{fmtL(c.liters_spent)}</Td>
                  <Td label="Result" style={{ color: c.status === "given" ? COLORS.green : COLORS.textMuted, fontWeight: 600 }}>
                    {c.status === "given" ? "Given" : "Declined"}{c.resolved_by ? ` by ${c.resolved_by}` : ""}
                  </Td>
                  <Td>
                    <div className="row-actions">
                      <Btn small kind="ghost" onClick={() => undoClaim(c)} title="Remove this record and return the liters"><X size={12} /> Undo</Btn>
                    </div>
                  </Td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </div>
  );
}
