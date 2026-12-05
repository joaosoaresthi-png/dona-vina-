import { createHash } from "node:crypto";
import admin from "firebase-admin";

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).end();
  const { store, key, proof } = req.body || {};
  if (![store, key, proof].every(value => typeof value === "string") ||
      !/^[\w-]{1,160}$/.test(store) || !/^[a-zA-Z0-9]{20}$/.test(key) ||
      !/^[a-f0-9]{64}$/.test(proof)) return res.status(400).end();
  try {
    if (!admin.apps.length) {
      admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
    }
    const db = admin.firestore();
    const ref = db.collection("stores").doc(store).collection("orders").doc(key);
    const hash = createHash("sha256").update(proof).digest("hex");
    const id = await db.runTransaction(async tx => {
      const order = (await tx.get(ref)).data();
      if (!order || order.numberingHash !== hash) return null;
      if (order.sequenceAssigned === true) return order.id;
      const prefix = order.numberingPrefix;
      if (!["PDV", "PED"].includes(prefix) || order.id !== prefix + "-" + key) return null;
      const counter = ref.parent.parent.collection("orderCounters").doc(prefix);
      const snap = await tx.get(counter);
      const last = snap.exists ? snap.get("last") : 0;
      if (!Number.isSafeInteger(last) || last < 0 || !Number.isSafeInteger(last + 1)) throw new Error("Invalid counter");
      const number = prefix + "-" + String(last + 1).padStart(4, "0");
      tx.set(counter, { last: last + 1 });
      tx.update(ref, { id: number, sequenceAssigned: true });
      return number;
    });
    return id ? res.status(200).json({ id }) : res.status(404).end();
  } catch {
    return res.status(503).json({ error: "Numeração temporariamente indisponível." });
  }
}
