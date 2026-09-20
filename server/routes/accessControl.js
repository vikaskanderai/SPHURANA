import { Router } from "express";
import { SCREENS } from "../roles.js";
import { loadAccessConfig, setAppScreens } from "../screenAccess.js";

export const accessControlRouter = Router();

// Mounted behind requireDeveloper in index.js — the Application Engineer can
// neither read nor edit the configuration that governs their own access.

accessControlRouter.get("/", (req, res) => {
  res.json({
    // The catalog travels with the config so the form renders whatever this
    // build actually supports, rather than a hardcoded list in the frontend
    // that could drift out of sync with the server's own gates.
    screens: SCREENS,
    appScreens: loadAccessConfig().appScreens,
  });
});

accessControlRouter.put("/", (req, res) => {
  const { appScreens } = req.body || {};
  if (!Array.isArray(appScreens)) {
    return res.status(400).json({ error: "appScreens must be an array of screen ids." });
  }
  // Unknown ids are dropped rather than rejected (see screenAccess.js), so
  // the response echoes what was actually stored — the client shouldn't have
  // to assume its request was applied verbatim.
  try {
    res.json({ ok: true, appScreens: setAppScreens(appScreens) });
  } catch (err) {
    res.status(500).json({ error: `Could not save access configuration: ${err.message}` });
  }
});
