/* SMARTSTOCK APP.JSX - CODE GUIDE
 * Imports: React hooks and Firebase Authentication functions.
 * Inventory helpers: merge duplicate products and create stable IDs.
 * Sales helpers: expand historical sales data into daily records.
 * trainDemandRegression: prepare model features, fit Ridge Regression and calculate MAE/RMSE/R2.
 * EventDemandPlanner: event selection, uplift slider and adjusted demand calculations.
 * App component: all application state, authentication handlers, data workflows and page rendering.
 * Auth sections: signup, login, password reset, social login and phone-based MFA.
 * Data sections: inventory, CSV import, sales history, local persistence and activity log.
 * UI sections: welcome page, feature details, dashboard and authentication screens.
 * Existing application logic is retained; comments are navigation/explanation only.
 */

import { useEffect, useMemo, useRef, useState } from "react";

const translatedNodeOriginals = new WeakMap();



import {

  signInWithEmailAndPassword,
  onAuthStateChanged,

  signInWithPopup,

  createUserWithEmailAndPassword,

  sendEmailVerification,

  sendPasswordResetEmail,

  GoogleAuthProvider,

  OAuthProvider,

  signOut,

  EmailAuthProvider,

  reauthenticateWithCredential,

  multiFactor,

  PhoneAuthProvider,

  PhoneMultiFactorGenerator,

  RecaptchaVerifier,

  getMultiFactorResolver,

} from "firebase/auth";



import { auth } from "./firebase";

import "./App.css";



// Give every inventory row a unique, stable React key. Older CSV imports or
// browser data can contain duplicate IDs; React then cannot reliably reconcile
// the inventory table, which can make a row appear not to change.
// INVENTORY: merge duplicate product records and return the cleaned rows plus a merge summary.
function mergeInventoryRecordsDetailed(records) {
  if (!Array.isArray(records)) return { items: [], mergedCount: 0, groups: [] };
  const groups = new Map();
  records.forEach((record, index) => {
    const item = record && typeof record === "object" ? record : {};
    const sku = String(item.sku || "").trim().toLowerCase();
    const key = sku ? `sku:${sku}` : `id:${String(item.id ?? `row-${index}`)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  });

  const mergedGroups = [];
  const items = [];
  groups.forEach((group, key) => {
    // Prefer a real/manual inventory record over a sales-history placeholder.
    const ordered = [...group].sort((a, b) =>
      Number(Boolean(a.csvImported || a.stockQuantityKnown === false)) -
      Number(Boolean(b.csvImported || b.stockQuantityKnown === false))
    );
    const primary = ordered[0];
    const knownStockRows = group.filter(item => item.stockQuantityKnown !== false && item.quantity != null && Number.isFinite(Number(item.quantity)));
    const byLocation = new Map();
    knownStockRows.forEach(item => {
      const location = String(item.location || "").trim().toLowerCase() || "__unspecified__";
      const current = byLocation.get(location);
      const quantity = Math.max(0, Number(item.quantity));
      // Repeated copies for the same location are duplicates: retain the
      // largest recorded quantity rather than counting the same stock twice.
      if (!current || quantity > current.quantity) byLocation.set(location, { quantity, item });
    });
    const distinctLocations = Array.from(byLocation.entries());
    const mergedQuantity = distinctLocations.reduce((sum, [, value]) => sum + value.quantity, 0);
    const knownStock = knownStockRows.length > 0;
    const allLocations = Array.from(new Set(group.map(item => String(item.location || "").trim()).filter(Boolean)));
    const histories = group.flatMap(item => Array.isArray(item.stockHistory) ? item.stockHistory : []);
    const merged = {
      ...primary,
      id: primary.id ?? `smartstock-${String(primary.sku || "item").replace(/[^a-zA-Z0-9_-]/g, "")}`,
      quantity: knownStock ? mergedQuantity : null,
      stockQuantityKnown: knownStock,
      location: allLocations.length > 1 ? allLocations.join(", ") : (allLocations[0] || primary.location || ""),
      stockHistory: histories.filter((entry, index, list) =>
        list.findIndex(other => String(other.id) === String(entry.id)) === index
      ).slice(-100),
      mergedRecordCount: group.length
    };
    if (group.length > 1) {
      mergedGroups.push({ sku: primary.sku || primary.name || key, count: group.length, locations: allLocations });
    }
    items.push(merged);
  });

  const usedIds = new Set();
  const uniqueItems = items.map((item, index) => {
    let id = item.id;
    if (id == null || usedIds.has(String(id))) {
      const base = `smartstock-${String(item.sku || "item").replace(/[^a-zA-Z0-9_-]/g, "") || "item"}-${index}`;
      id = base;
      let suffix = 1;
      while (usedIds.has(String(id))) id = `${base}-${suffix++}`;
    }
    usedIds.add(String(id));
    return { ...item, id };
  });
  return {
    items: uniqueItems,
    mergedCount: records.length - uniqueItems.length,
    groups: mergedGroups
  };
}

// INVENTORY: convenience wrapper that returns only the cleaned product list.
function normalizeInventoryRecords(records) {
  return mergeInventoryRecordsDetailed(records).items;
}

// INVENTORY: turn duplicate-merge details into a message the user can understand.
function describeInventoryMerge(result) {
  if (!result || !result.mergedCount) return "";
  const details = result.groups
    .map(group => `${group.sku}: ${group.count} records → 1`)
    .join("; ");
  return `Merged ${result.mergedCount} duplicate inventory record(s). Stock from different locations was added; repeated records at the same location were counted once using the highest quantity. ${details}`;
}

// SALES DATA: expand compact product/store/day data into individual dated sales records.
function expandSalesHistory(compact) {
  if (Array.isArray(compact)) return compact;
  if (!compact || !Array.isArray(compact.rows) || !Array.isArray(compact.products) || !Array.isArray(compact.stores)) return [];
  return compact.rows.map(row => ({
    productId: compact.products[row[0]] || "",
    storeId: compact.stores[row[1]] || "",
    date: String(row[2] || ""),
    salesQuantity: Number(row[3] || 0),
    sellPrice: Number(row[4] || 0),
    lag1: Number(row[5] || 0), lag7: Number(row[6] || 0), lag28: Number(row[7] || 0),
    rolling7: Number(row[8] || 0), rolling28: Number(row[9] || 0),
    wday: Number(row[10] || 0), month: Number(row[11] || 0),
    weekend: Number(row[12] || 0), split: String(row[13] || "train")
  })).filter(record => record.productId && record.storeId && record.date);
}

// FORECAST MODEL: prepare features, fit Ridge Regression, evaluate it and return a prediction function.
function trainDemandRegression(records) {
  const featureKeys = ["lag1", "lag7", "lag28", "rolling7", "rolling28", "sellPrice", "wday", "month", "weekend"];
  const valid = records.filter(row => Number.isFinite(Number(row.salesQuantity)) && Number(row.salesQuantity) >= 0);
  const train = valid.filter(row => row.split === "train");
  const test = valid.filter(row => row.split === "test");
  const trainingRows = train.length ? train : valid.filter(row => row.split !== "test");
  if (trainingRows.length < 10) return { ready: false, predict: () => 0, metrics: null, trainCount: trainingRows.length, testCount: test.length };
  const raw = row => featureKeys.map(key => Number(row[key] || 0));
  const means = featureKeys.map((_, j) => trainingRows.reduce((sum, row) => sum + raw(row)[j], 0) / trainingRows.length);
  const scales = featureKeys.map((_, j) => {
    const variance = trainingRows.reduce((sum, row) => sum + (raw(row)[j] - means[j]) ** 2, 0) / trainingRows.length;
    return Math.sqrt(variance) || 1;
  });
  const dim = featureKeys.length + 1;
  const matrix = Array.from({ length: dim }, () => Array(dim).fill(0));
  const vector = Array(dim).fill(0);
  trainingRows.forEach(row => {
    const x = [1, ...raw(row).map((v, j) => (v - means[j]) / scales[j])];
    const y = Math.log1p(Number(row.salesQuantity));
    for (let i = 0; i < dim; i += 1) {
      vector[i] += x[i] * y;
      for (let j = 0; j < dim; j += 1) matrix[i][j] += x[i] * x[j];
    }
  });
  // Ridge regularization; do not penalize the intercept.
  for (let i = 1; i < dim; i += 1) matrix[i][i] += 0.1;
  // Solve the small normal-equation system with pivoted Gaussian elimination.
  const a = matrix.map((row, i) => [...row, vector[i]]);
  for (let col = 0; col < dim; col += 1) {
    let pivot = col;
    for (let r = col + 1; r < dim; r += 1) if (Math.abs(a[r][col]) > Math.abs(a[pivot][col])) pivot = r;
    [a[col], a[pivot]] = [a[pivot], a[col]];
    const divisor = a[col][col] || 1e-12;
    for (let j = col; j <= dim; j += 1) a[col][j] /= divisor;
    for (let r = 0; r < dim; r += 1) if (r !== col) {
      const factor = a[r][col];
      for (let j = col; j <= dim; j += 1) a[r][j] -= factor * a[col][j];
    }
  }
  const beta = a.map(row => row[dim]);
  const predict = row => {
    const x = raw(row);
    const score = beta[0] + x.reduce((sum, value, j) => sum + ((value - means[j]) / scales[j]) * beta[j + 1], 0);
    return Math.max(0, Math.expm1(Math.max(-20, Math.min(20, score))));
  };
  const evaluated = test.length ? test : trainingRows;
  const errors = evaluated.map(row => ({ actual: Number(row.salesQuantity), predicted: predict(row) }));
  const mae = errors.reduce((sum, row) => sum + Math.abs(row.actual - row.predicted), 0) / errors.length;
  const rmse = Math.sqrt(errors.reduce((sum, row) => sum + (row.actual - row.predicted) ** 2, 0) / errors.length);
  const actualMean = errors.reduce((sum, row) => sum + row.actual, 0) / errors.length;
  const total = errors.reduce((sum, row) => sum + (row.actual - actualMean) ** 2, 0);
  const residual = errors.reduce((sum, row) => sum + (row.actual - row.predicted) ** 2, 0);
  return { ready: true, predict, trainCount: trainingRows.length, testCount: test.length, metrics: { mae, rmse, r2: total ? 1 - residual / total : 0, evaluatedCount: errors.length, evaluationType: test.length ? "held-out test" : "training" } };
}


const EVENT_SCENARIO_PRESETS = {
  Diwali: 35,
  Holi: 20,
  "Eid / festive season": 18,
  Christmas: 22,
  "New Year": 15,
  "Back-to-school": 12,
  "Major sale / promotion": 30,
  "Custom event": 0,
};

// EVENT PLANNER: calculate how an event-related percentage uplift changes forecast demand.
function EventDemandPlanner({ salesForecastRows, salesHistory, analyticsLatestDate }) {
  const [selectedEventScenario, setSelectedEventScenario] = useState("Diwali");
  const [eventUpliftPercent, setEventUpliftPercent] = useState(25);
  const eventSliderRef = useRef(null);

  const updateEventUplift = value => {
    const parsed = Number(value);
    const nextValue = Number.isFinite(parsed) ? Math.min(100, Math.max(-50, parsed)) : 25;
    // Keep the native range control in sync directly; React state drives the
    // percentage and forecast figures. This avoids the controlled-range snapback.
    if (eventSliderRef.current && Number(eventSliderRef.current.value) !== nextValue) {
      eventSliderRef.current.value = String(nextValue);
    }
    setEventUpliftPercent(nextValue);
  };

  // This component owns the slider state. Dragging it therefore updates only
  // this small planner instead of rerendering the entire SmartStock dashboard.
  const eventFallbackRows = useMemo(() => {
    if (!salesHistory.length || !analyticsLatestDate) return [];
    const latestTime = new Date(`${analyticsLatestDate}T00:00:00Z`).getTime();
    const cutoffTime = latestTime - 27 * 86400000;
    const grouped = new Map();

    salesHistory.forEach(record => {
      const time = new Date(`${record.date}T00:00:00Z`).getTime();
      if (!Number.isFinite(time) || time < cutoffTime || time > latestTime) return;

      const productId = String(record.productId || "Unknown product");
      const current = grouped.get(productId) || {
        productId,
        forecast28: 0,
        units28: 0,
        stores: new Set()
      };
      const units = Math.max(0, Number(record.salesQuantity) || 0);
      current.forecast28 += units;
      current.units28 += units;
      current.stores.add(record.storeId);
      grouped.set(productId, current);
    });

    return Array.from(grouped.values()).map(row => ({
      ...row,
      stores: row.stores.size,
      baselineType: "recent-sales fallback"
    }));
  }, [salesHistory, analyticsLatestDate]);

  const modelForecastHasUnits = salesForecastRows.some(row => Number(row.forecast28) > 0);
  const useRecentSalesBaseline = !modelForecastHasUnits && eventFallbackRows.some(row => Number(row.forecast28) > 0);
  const eventScenarioBaseRows = modelForecastHasUnits
    ? salesForecastRows
    : useRecentSalesBaseline
      ? eventFallbackRows
      : salesForecastRows.length
        ? salesForecastRows
        : eventFallbackRows;
  const eventBaselineType = modelForecastHasUnits
    ? "model forecast"
    : useRecentSalesBaseline
      ? "recent 28-day sales (model forecast was zero)"
      : eventScenarioBaseRows.length
        ? "model forecast"
        : "no sales data";

  const appliedEventChange = Number.isFinite(Number(eventUpliftPercent))
    ? Number(eventUpliftPercent)
    : 0;
  const eventMultiplier = Math.max(0, 1 + appliedEventChange / 100);

  const eventScenarioForecast = eventScenarioBaseRows.map(row => {
    const baseline = Math.max(0, Number(row.forecast28) || 0);
    const eventForecast28 = baseline * eventMultiplier;
    return {
      ...row,
      forecast28: baseline,
      eventForecast28,
      extraEventUnits: eventForecast28 - baseline
    };
  });

  const eventBaselineUnits = eventScenarioForecast.reduce((sum, row) => sum + row.forecast28, 0);
  const eventAdjustedUnits = eventScenarioForecast.reduce((sum, row) => sum + row.eventForecast28, 0);
  const eventExtraUnits = eventScenarioForecast.reduce((sum, row) => sum + row.extraEventUnits, 0);

  return (
    <section className="forecast-event-planner" aria-label="Festival and event demand planner">
      <div className="forecast-event-intro">
        <span className="workspace-eyebrow">SEASONAL DEMAND PLANNER</span>
        <h2>Festival &amp; major-event impact</h2>
        <p>Test how a festival, holiday or promotion could change your next 28 days of demand. Adjust the expected uplift to run a what-if scenario.</p>
      </div>

      <div className="forecast-event-controls">
        <label>
          Event or occasion
          <select
            value={selectedEventScenario}
            onChange={event => {
              const nextScenario = event.target.value;
              setSelectedEventScenario(nextScenario);
              updateEventUplift(EVENT_SCENARIO_PRESETS[nextScenario] ?? 0);
            }}
          >
            {Object.keys(EVENT_SCENARIO_PRESETS).map(name => (
              <option key={name} value={name}>{name}</option>
            ))}
          </select>
        </label>

        <label className="forecast-event-uplift">
          Expected sales change
          <strong>{appliedEventChange > 0 ? "+" : ""}{appliedEventChange}%</strong>
          <input
            aria-label="Expected sales change percentage"
            type="range"
            min="-50"
            max="100"
            step="1"
            ref={eventSliderRef}
            defaultValue={25}
            onInput={event => updateEventUplift(event.currentTarget.value)}
            onChange={event => updateEventUplift(event.currentTarget.value)}
          />
          <small>Move the slider to model a decrease or increase.</small>
        </label>
      </div>

      <div className="forecast-event-results">
        <div>
          <span>Baseline forecast · 28 days</span>
          <strong>{eventBaselineUnits.toLocaleString(undefined, { maximumFractionDigits: 0 })} units</strong>
        </div>
        <div>
          <span>Event-adjusted estimate</span>
          <strong>{eventAdjustedUnits.toLocaleString(undefined, { maximumFractionDigits: 0 })} units</strong>
        </div>
        <div>
          <span>Change vs baseline</span>
          <strong className={eventExtraUnits >= 0 ? "positive" : "negative"}>
            {eventExtraUnits >= 0 ? "+" : "−"}{Math.abs(eventExtraUnits).toLocaleString(undefined, { maximumFractionDigits: 0 })} units
          </strong>
        </div>
      </div>

      {eventScenarioForecast.length ? (
        <>
          <p className="forecast-event-disclaimer">
            Baseline source: {eventBaselineType}. {useRecentSalesBaseline
              ? "Recent observed sales are used because the model returned zero forecast units."
              : salesForecastRows.length
                ? "Uses the trained demand model."
                : "The model forecast is not ready, so recent observed sales are used as a temporary comparison baseline."}
          </p>
          <div className="forecast-event-table-wrap">
            <table className="forecast-event-table">
              <thead>
                <tr>
                  <th>Product</th>
                  <th>Normal forecast</th>
                  <th>Event estimate</th>
                  <th>Extra / fewer units</th>
                </tr>
              </thead>
              <tbody>
                {eventScenarioForecast
                  .slice()
                  .sort((a, b) => b.extraEventUnits - a.extraEventUnits)
                  .slice(0, 8)
                  .map(row => (
                    <tr key={row.productId}>
                      <td>{row.productId}</td>
                      <td>{row.forecast28.toLocaleString(undefined, { maximumFractionDigits: 1 })}</td>
                      <td>{row.eventForecast28.toLocaleString(undefined, { maximumFractionDigits: 1 })}</td>
                      <td>{row.extraEventUnits >= 0 ? "+" : ""}{row.extraEventUnits.toLocaleString(undefined, { maximumFractionDigits: 1 })}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <p className="analytics-empty">Import sales history to calculate an event-adjusted demand estimate.</p>
      )}

      <p className="forecast-event-disclaimer">
        Planning estimate only—not a measured festival effect. The default uplift is an editable assumption; SmartStock does not yet learn event-specific effects from past festival dates.
      </p>
    </section>
  );
}


// MAIN APP: holds the shared state, event handlers, data workflows and screens for SmartStock.
function App() {

  const salesHoverFrameRef = useRef(0);
  const salesHoverOverlayRef = useRef(null);
  const salesHoverCrosshairRef = useRef(null);
  const salesHoverDotRef = useRef(null);
  const salesHoverTooltipRectRef = useRef(null);
  const salesHoverDateTextRef = useRef(null);
  const salesHoverValueTextRef = useRef(null);
  const [selectedAnalyticsProductId, setSelectedAnalyticsProductId] = useState("");

  // ==========================================

  // LOGIN / SIGNUP

  // ==========================================



  const [isSignup, setIsSignup] = useState(false);



  const [email, setEmail] = useState("");

  const [password, setPassword] = useState("");

  const [confirmPassword, setConfirmPassword] = useState("");



  // ==========================================

  // SHOW / HIDE PASSWORD

  // ==========================================



  const [showPassword, setShowPassword] = useState(false);

  const [showConfirmPassword, setShowConfirmPassword] =

    useState(false);



  // ==========================================

  // MFA

  // ==========================================



  const [currentUser, setCurrentUser] = useState(null);



  const [phoneNumber, setPhoneNumber] = useState("");

  const [verificationCode, setVerificationCode] =

    useState("");



  const [verificationId, setVerificationId] =

    useState(null);



  const [mfaResolver, setMfaResolver] =

    useState(null);



  // ==========================================

  // SCREEN

  // ==========================================



  const [screen, setScreen] = useState("welcome");
  const [previousScreen, setPreviousScreen] = useState("welcome");
  const [featureModal, setFeatureModal] = useState(null);
  const [workspaceSection, setWorkspaceSection] = useState("overview");


  const [language, setLanguage] = useState(() => localStorage.getItem("smartstock-language") || "en");
  const translations = {
    en: { Overview:"Overview", Products:"Products", Analytics:"Analytics", Forecasting:"Forecasting", "Activity log":"Activity log", "Low-stock alerts":"Low-stock alerts", "Inventory overview":"Inventory overview", "Add product":"Add product", "Sign out":"Sign out", "Quick tip":"Quick tip", "Inventory workspace":"Inventory workspace", "YOUR WORKSPACE":"YOUR WORKSPACE", "See what you have, find what needs attention, and keep stock organized.":"See what you have, find what needs attention, and keep stock organized.", "Local demo workspace.":"Local demo workspace.", "Review changes before importing":"Review changes before importing", Cancel:"Cancel", "Confirm and import":"Confirm and import", Details:"Details", Edit:"Edit", "Adjust stock":"Adjust stock", Remove:"Remove" },
    hi: { Overview:"अवलोकन", Products:"उत्पाद", Analytics:"विश्लेषण", Forecasting:"पूर्वानुमान", "Activity log":"गतिविधि लॉग", "Low-stock alerts":"कम स्टॉक अलर्ट", "Inventory overview":"इन्वेंटरी अवलोकन", "Add product":"उत्पाद जोड़ें", "Sign out":"साइन आउट", "Quick tip":"त्वरित सुझाव", "Inventory workspace":"इन्वेंटरी कार्यक्षेत्र", "YOUR WORKSPACE":"आपका कार्यक्षेत्र", "See what you have, find what needs attention, and keep stock organized.":"अपना स्टॉक देखें, ज़रूरी चीज़ों पर ध्यान दें और व्यवस्थित रहें।", "Local demo workspace.":"स्थानीय डेमो कार्यक्षेत्र।", "Review changes before importing":"इम्पोर्ट से पहले बदलाव देखें", Cancel:"रद्द करें", "Confirm and import":"पुष्टि करें और इम्पोर्ट करें", Details:"विवरण", Edit:"संपादित करें", "Adjust stock":"स्टॉक समायोजित करें", Remove:"हटाएँ" },
    es: { Overview:"Resumen", Products:"Productos", Analytics:"Analítica", Forecasting:"Pronóstico", "Activity log":"Registro de actividad", "Low-stock alerts":"Alertas de pocas existencias", "Inventory overview":"Resumen del inventario", "Add product":"Añadir producto", "Sign out":"Cerrar sesión", "Quick tip":"Consejo rápido", "Inventory workspace":"Espacio de inventario", "YOUR WORKSPACE":"TU ESPACIO", "See what you have, find what needs attention, and keep stock organized.":"Consulta tu inventario, detecta necesidades y mantén el stock organizado.", "Local demo workspace.":"Espacio de demostración local.", "Review changes before importing":"Revisa los cambios antes de importar", Cancel:"Cancelar", "Confirm and import":"Confirmar e importar", Details:"Detalles", Edit:"Editar", "Adjust stock":"Ajustar existencias", Remove:"Eliminar" },
    fr: { Overview:"Vue d’ensemble", Products:"Produits", Analytics:"Analytique", Forecasting:"Prévisions", "Activity log":"Journal d’activité", "Low-stock alerts":"Alertes de stock faible", "Inventory overview":"Vue d’ensemble du stock", "Add product":"Ajouter un produit", "Sign out":"Déconnexion", "Quick tip":"Astuce", "Inventory workspace":"Espace de stock", "YOUR WORKSPACE":"VOTRE ESPACE", "See what you have, find what needs attention, and keep stock organized.":"Consultez le stock, repérez les besoins et restez organisé.", "Local demo workspace.":"Espace de démonstration local.", "Review changes before importing":"Vérifiez les modifications avant l’importation", Cancel:"Annuler", "Confirm and import":"Confirmer et importer", Details:"Détails", Edit:"Modifier", "Adjust stock":"Ajuster le stock", Remove:"Supprimer" },
    de: { Overview:"Übersicht", Products:"Produkte", Analytics:"Analysen", Forecasting:"Prognose", "Activity log":"Aktivitätsprotokoll", "Low-stock alerts":"Warnungen bei niedrigem Bestand", "Inventory overview":"Bestandsübersicht", "Add product":"Produkt hinzufügen", "Sign out":"Abmelden", "Quick tip":"Kurzer Tipp", "Inventory workspace":"Lagerbereich", "YOUR WORKSPACE":"IHR ARBEITSBEREICH", "See what you have, find what needs attention, and keep stock organized.":"Bestand prüfen, Handlungsbedarf erkennen und organisiert bleiben.", "Local demo workspace.":"Lokaler Demo-Arbeitsbereich.", "Review changes before importing":"Änderungen vor dem Import prüfen", Cancel:"Abbrechen", "Confirm and import":"Bestätigen und importieren", Details:"Details", Edit:"Bearbeiten", "Adjust stock":"Bestand anpassen", Remove:"Entfernen" } ,
    mr: { Overview:"आढावा", Products:"उत्पादने", Analytics:"विश्लेषण", Forecasting:"अंदाज", "Activity log":"क्रियाकलाप नोंद", "Low-stock alerts":"कमी साठ्याच्या सूचना", "Inventory overview":"साठ्याचा आढावा", "Add product":"उत्पादन जोडा", "Sign out":"साइन आउट", "Quick tip":"झटपट सूचना", "Inventory workspace":"साठा कार्यक्षेत्र", "YOUR WORKSPACE":"तुमचे कार्यक्षेत्र", Cancel:"रद्द करा", Details:"तपशील", Edit:"संपादित करा", "Adjust stock":"साठा समायोजित करा", Remove:"काढून टाका" },
    bn: { Overview:"সংক্ষিপ্ত বিবরণ", Products:"পণ্য", Analytics:"বিশ্লেষণ", Forecasting:"পূর্বাভাস", "Activity log":"কার্যকলাপের লগ", "Low-stock alerts":"কম স্টকের সতর্কতা", "Inventory overview":"ইনভেন্টরি বিবরণ", "Add product":"পণ্য যোগ করুন", "Sign out":"সাইন আউট", "Quick tip":"দ্রুত পরামর্শ", "Inventory workspace":"ইনভেন্টরি কর্মক্ষেত্র", "YOUR WORKSPACE":"আপনার কর্মক্ষেত্র", Cancel:"বাতিল", Details:"বিস্তারিত", Edit:"সম্পাদনা", "Adjust stock":"স্টক সামঞ্জস্য করুন", Remove:"সরান" },
    ta: { Overview:"கண்ணோட்டம்", Products:"தயாரிப்புகள்", Analytics:"பகுப்பாய்வு", Forecasting:"முன்னறிவிப்பு", "Activity log":"செயல்பாட்டு பதிவு", "Low-stock alerts":"குறைந்த இருப்பு எச்சரிக்கைகள்", "Inventory overview":"சரக்கு கண்ணோட்டம்", "Add product":"தயாரிப்பைச் சேர்", "Sign out":"வெளியேறு", "Quick tip":"விரைவு குறிப்பு", "Inventory workspace":"சரக்கு பணியிடம்", "YOUR WORKSPACE":"உங்கள் பணியிடம்", Cancel:"ரத்து செய்", Details:"விவரங்கள்", Edit:"திருத்து", "Adjust stock":"இருப்பைச் சரிசெய்", Remove:"நீக்கு" },
    te: { Overview:"అవలోకనం", Products:"ఉత్పత్తులు", Analytics:"విశ్లేషణలు", Forecasting:"అంచనా", "Activity log":"కార్యకలాపాల చిట్టా", "Low-stock alerts":"తక్కువ నిల్వ హెచ్చరికలు", "Inventory overview":"నిల్వ అవలోకనం", "Add product":"ఉత్పత్తిని జోడించండి", "Sign out":"సైన్ అవుట్", "Quick tip":"త్వరిత సూచన", "Inventory workspace":"ఇన్వెంటరీ కార్యస్థలం", "YOUR WORKSPACE":"మీ కార్యస్థలం", Cancel:"రద్దు", Details:"వివరాలు", Edit:"సవరించు", "Adjust stock":"నిల్వను సర్దుబాటు చేయండి", Remove:"తొలగించు" },
    gu: { Overview:"ઝાંખી", Products:"ઉત્પાદનો", Analytics:"વિશ્લેષણ", Forecasting:"આગાહી", "Activity log":"પ્રવૃત્તિ નોંધ", "Low-stock alerts":"ઓછા સ્ટોકની ચેતવણીઓ", "Inventory overview":"ઇન્વેન્ટરી ઝાંખી", "Add product":"ઉત્પાદન ઉમેરો", "Sign out":"સાઇન આઉટ", "Quick tip":"ઝડપી સૂચન", "Inventory workspace":"ઇન્વેન્ટરી કાર્યસ્થળ", "YOUR WORKSPACE":"તમારું કાર્યસ્થળ", Cancel:"રદ કરો", Details:"વિગતો", Edit:"ફેરફાર કરો", "Adjust stock":"સ્ટોક ગોઠવો", Remove:"દૂર કરો" },
    kn: { Overview:"ಅವಲೋಕನ", Products:"ಉತ್ಪನ್ನಗಳು", Analytics:"ವಿಶ್ಲೇಷಣೆ", Forecasting:"ಮುನ್ಸೂಚನೆ", "Activity log":"ಚಟುವಟಿಕೆ ದಾಖಲೆ", "Low-stock alerts":"ಕಡಿಮೆ ಸ್ಟಾಕ್ ಎಚ್ಚರಿಕೆಗಳು", "Inventory overview":"ದಾಸ್ತಾನು ಅವಲೋಕನ", "Add product":"ಉತ್ಪನ್ನ ಸೇರಿಸಿ", "Sign out":"ಸೈನ್ ಔಟ್", "Quick tip":"ತ್ವರಿತ ಸಲಹೆ", "Inventory workspace":"ದಾಸ್ತಾನು ಕಾರ್ಯಕ್ಷೇತ್ರ", "YOUR WORKSPACE":"ನಿಮ್ಮ ಕಾರ್ಯಕ್ಷೇತ್ರ", Cancel:"ರದ್ದುಮಾಡಿ", Details:"ವಿವರಗಳು", Edit:"ತಿದ್ದುಪಡಿ", "Adjust stock":"ಸ್ಟಾಕ್ ಹೊಂದಿಸಿ", Remove:"ತೆಗೆದುಹಾಕಿ" },
    ml: { Overview:"അവലോകനം", Products:"ഉൽപ്പന്നങ്ങൾ", Analytics:"വിശകലനം", Forecasting:"പ്രവചനം", "Activity log":"പ്രവർത്തന രേഖ", "Low-stock alerts":"കുറഞ്ഞ സ്റ്റോക്ക് മുന്നറിയിപ്പുകൾ", "Inventory overview":"ഇൻവെന്ററി അവലോകനം", "Add product":"ഉൽപ്പന്നം ചേർക്കുക", "Sign out":"സൈൻ ഔട്ട്", "Quick tip":"ദ്രുത നിർദ്ദേശം", "Inventory workspace":"ഇൻവെന്ററി പ്രവർത്തനമേഖല", "YOUR WORKSPACE":"നിങ്ങളുടെ പ്രവർത്തനമേഖല", Cancel:"റദ്ദാക്കുക", Details:"വിശദാംശങ്ങൾ", Edit:"തിരുത്തുക", "Adjust stock":"സ്റ്റോക്ക് ക്രമീകരിക്കുക", Remove:"നീക്കം ചെയ്യുക" },
    pa: { Overview:"ਜਾਇਜ਼ਾ", Products:"ਉਤਪਾਦ", Analytics:"ਵਿਸ਼ਲੇਸ਼ਣ", Forecasting:"ਅਨੁਮਾਨ", "Activity log":"ਗਤੀਵਿਧੀ ਲੌਗ", "Low-stock alerts":"ਘੱਟ ਸਟਾਕ ਚੇਤਾਵਨੀਆਂ", "Inventory overview":"ਸਟਾਕ ਦਾ ਜਾਇਜ਼ਾ", "Add product":"ਉਤਪਾਦ ਸ਼ਾਮਲ ਕਰੋ", "Sign out":"ਸਾਈਨ ਆਉਟ", "Quick tip":"ਤੁਰੰਤ ਸੁਝਾਅ", "Inventory workspace":"ਸਟਾਕ ਕਾਰਜ-ਖੇਤਰ", "YOUR WORKSPACE":"ਤੁਹਾਡਾ ਕਾਰਜ-ਖੇਤਰ", Cancel:"ਰੱਦ ਕਰੋ", Details:"ਵੇਰਵੇ", Edit:"ਸੋਧੋ", "Adjust stock":"ਸਟਾਕ ਬਦਲੋ", Remove:"ਹਟਾਓ" },
    ur: { Overview:"جائزہ", Products:"مصنوعات", Analytics:"تجزیات", Forecasting:"پیش گوئی", "Activity log":"سرگرمی کا ریکارڈ", "Low-stock alerts":"کم اسٹاک کی تنبیہات", "Inventory overview":"انوینٹری کا جائزہ", "Add product":"مصنوعات شامل کریں", "Sign out":"سائن آؤٹ", "Quick tip":"فوری مشورہ", "Inventory workspace":"انوینٹری ورک اسپیس", "YOUR WORKSPACE":"آپ کی ورک اسپیس", Cancel:"منسوخ کریں", Details:"تفصیلات", Edit:"ترمیم", "Adjust stock":"اسٹاک ایڈجسٹ کریں", Remove:"ہٹائیں" }
  };
  const t = (label) => translations[language]?.[label] || label;
  // Translate static UI copy throughout the existing app, including screens and modals
  // that are not yet wired to the t() helper. Product names and user-entered data are untouched.
  const uiTranslations = {
    hi: {"Features":"विशेषताएँ","Log In":"लॉग इन","Get Started":"शुरू करें","Get Started ":"शुरू करें","Everything you need to stay in control.":"नियंत्रण बनाए रखने के लिए आपको जो कुछ चाहिए।","Make your inventory smarter.":"अपनी इन्वेंटरी को और स्मार्ट बनाएं।","Less guesswork. More control.":"कम अनुमान, अधिक नियंत्रण।","POWERFUL FEATURES":"शक्तिशाली सुविधाएँ","Inventory analytics":"इन्वेंटरी विश्लेषण","Demand Forecasting":"मांग का पूर्वानुमान","Stock Alerts":"स्टॉक अलर्ट","Product details":"उत्पाद विवरण","Product inventory":"उत्पाद इन्वेंटरी","Product name":"उत्पाद का नाम","SKU / product code":"SKU / उत्पाद कोड","Category":"श्रेणी","Quantity in stock":"स्टॉक में मात्रा","Reorder threshold":"दोबारा ऑर्डर की सीमा","Unit cost (₹)":"प्रति इकाई लागत (₹)","Supplier":"आपूर्तिकर्ता","Storage location":"भंडारण स्थान","Product notes":"उत्पाद नोट्स","Save changes":"बदलाव सहेजें","Add product":"उत्पाद जोड़ें","Remove item":"आइटम हटाएं","Import CSV":"CSV आयात करें","Export CSV":"CSV निर्यात करें","Search, sort, inspect, and maintain every product from one table.":"एक ही तालिका से उत्पाद खोजें, क्रमबद्ध करें, देखें और प्रबंधित करें।","No products found":"कोई उत्पाद नहीं मिला","No activity yet":"अभी कोई गतिविधि नहीं","Recent activity":"हाल की गतिविधि","Low Stock":"कम स्टॉक","In Stock":"स्टॉक में उपलब्ध","Stock value":"स्टॉक का मूल्य","Products tracked":"ट्रैक किए गए उत्पाद","Current snapshot":"वर्तमान स्थिति","Forecasting & restock plan":"पूर्वानुमान और पुनः स्टॉक योजना","Forecast preview plus actionable replenishment suggestions.":"पूर्वानुमान और उपयोगी पुनःपूर्ति सुझाव।","Review changes before importing":"आयात करने से पहले बदलावों की समीक्षा करें","Confirm and import":"पुष्टि करें और आयात करें","Cancel":"रद्द करें","Details":"विवरण","Edit product":"उत्पाद संपादित करें","Adjust stock":"स्टॉक समायोजित करें","Clear filters":"फ़िल्टर हटाएं","Refresh":"रीफ़्रेश","Refresh inventory":"इन्वेंटरी रीफ़्रेश करें","Status":"स्थिति","Action":"कार्रवाई","Notes":"नोट्स","Close":"बंद करें","Back to home ↑":"होम पर वापस ↑","Create Your Account":"अपना खाता बनाएं","Create your account":"अपना खाता बनाएं","Sign in with Google":"Google से साइन इन करें","Sign in with Microsoft":"Microsoft से साइन इन करें","Sign in with Apple":"Apple से साइन इन करें","Password requirements:":"पासवर्ड की आवश्यकताएं:","Stay organized":"व्यवस्थित रहें","Know your stock.":"अपने स्टॉक को जानें.","Plan ahead":"पहले से योजना बनाएं","Notice stock issues":"स्टॉक की समस्याएं पहचानें","One clear view":"एक स्पष्ट दृश्य","Organize inventory, spot potential shortages, and use demand insights to make more confident decisions—all in one workspace.":"इन्वेंटरी व्यवस्थित करें, संभावित कमी पहचानें और बेहतर निर्णय लेने के लिए मांग की जानकारी का उपयोग करें—सब एक ही कार्यक्षेत्र में।"},
    es: {"Features":"Funciones","Log In":"Iniciar sesión","Get Started":"Comenzar","Get Started ":"Comenzar","Everything you need to stay in control.":"Todo lo que necesitas para mantener el control.","Make your inventory smarter.":"Haz que tu inventario sea más inteligente.","Less guesswork. More control.":"Menos suposiciones. Más control.","POWERFUL FEATURES":"FUNCIONES POTENTES","Inventory analytics":"Analítica de inventario","Demand Forecasting":"Pronóstico de demanda","Stock Alerts":"Alertas de existencias","Product details":"Detalles del producto","Product inventory":"Inventario de productos","Product name":"Nombre del producto","SKU / product code":"SKU / código de producto","Category":"Categoría","Quantity in stock":"Cantidad en stock","Reorder threshold":"Umbral de reposición","Unit cost (₹)":"Coste unitario (₹)","Supplier":"Proveedor","Storage location":"Ubicación de almacenamiento","Product notes":"Notas del producto","Save changes":"Guardar cambios","Add product":"Añadir producto","Remove item":"Eliminar artículo","Import CSV":"Importar CSV","Export CSV":"Exportar CSV","Search, sort, inspect, and maintain every product from one table.":"Busca, ordena, revisa y administra todos los productos desde una tabla.","No products found":"No se encontraron productos","No activity yet":"Aún no hay actividad","Recent activity":"Actividad reciente","Low Stock":"Pocas existencias","In Stock":"En stock","Stock value":"Valor del inventario","Products tracked":"Productos registrados","Current snapshot":"Estado actual","Forecasting & restock plan":"Pronóstico y plan de reposición","Forecast preview plus actionable replenishment suggestions.":"Vista previa del pronóstico y sugerencias de reposición.","Review changes before importing":"Revisa los cambios antes de importar","Confirm and import":"Confirmar e importar","Cancel":"Cancelar","Details":"Detalles","Edit product":"Editar producto","Adjust stock":"Ajustar existencias","Clear filters":"Borrar filtros","Status":"Estado","Action":"Acción","Notes":"Notas","Close":"Cerrar","Back to home ↑":"Volver al inicio ↑","Create Your Account":"Crea tu cuenta","Create your account":"Crea tu cuenta","Sign in with Google":"Iniciar sesión con Google","Sign in with Microsoft":"Iniciar sesión con Microsoft","Sign in with Apple":"Iniciar sesión con Apple","Password requirements:":"Requisitos de contraseña:","Stay organized":"Mantente organizado","Know your stock.":"Conoce tus existencias.","Plan ahead":"Planifica con antelación","Notice stock issues":"Detecta problemas de stock","One clear view":"Una vista clara"},
    fr: {"Features":"Fonctionnalités","Log In":"Se connecter","Get Started":"Commencer","Get Started ":"Commencer","Everything you need to stay in control.":"Tout ce qu’il faut pour garder le contrôle.","Make your inventory smarter.":"Rendez votre inventaire plus intelligent.","Less guesswork. More control.":"Moins de suppositions. Plus de contrôle.","POWERFUL FEATURES":"FONCTIONNALITÉS PUISSANTES","Inventory analytics":"Analyse des stocks","Demand Forecasting":"Prévision de la demande","Stock Alerts":"Alertes de stock","Product details":"Détails du produit","Product inventory":"Inventaire des produits","Product name":"Nom du produit","SKU / product code":"SKU / code produit","Category":"Catégorie","Quantity in stock":"Quantité en stock","Reorder threshold":"Seuil de réapprovisionnement","Unit cost (₹)":"Coût unitaire (₹)","Supplier":"Fournisseur","Storage location":"Emplacement de stockage","Product notes":"Notes sur le produit","Save changes":"Enregistrer les modifications","Add product":"Ajouter un produit","Remove item":"Supprimer l’article","Import CSV":"Importer CSV","Export CSV":"Exporter CSV","Search, sort, inspect, and maintain every product from one table.":"Recherchez, triez, examinez et gérez tous les produits depuis un seul tableau.","No products found":"Aucun produit trouvé","No activity yet":"Aucune activité pour le moment","Recent activity":"Activité récente","Low Stock":"Stock faible","In Stock":"En stock","Stock value":"Valeur du stock","Products tracked":"Produits suivis","Current snapshot":"Aperçu actuel","Forecasting & restock plan":"Prévisions et plan de réapprovisionnement","Forecast preview plus actionable replenishment suggestions.":"Aperçu des prévisions et suggestions de réapprovisionnement.","Review changes before importing":"Vérifiez les modifications avant l’importation","Confirm and import":"Confirmer et importer","Cancel":"Annuler","Details":"Détails","Edit product":"Modifier le produit","Adjust stock":"Ajuster le stock","Clear filters":"Effacer les filtres","Status":"Statut","Action":"Action","Notes":"Notes","Close":"Fermer","Back to home ↑":"Retour à l’accueil ↑","Create Your Account":"Créez votre compte","Create your account":"Créer votre compte","Sign in with Google":"Se connecter avec Google","Sign in with Microsoft":"Se connecter avec Microsoft","Sign in with Apple":"Se connecter avec Apple","Password requirements:":"Exigences du mot de passe :","Stay organized":"Restez organisé","Know your stock.":"Connaissez votre stock.","Plan ahead":"Anticipez","Notice stock issues":"Repérez les problèmes de stock","One clear view":"Une vue claire"},
    de: {"Features":"Funktionen","Log In":"Anmelden","Get Started":"Loslegen","Get Started ":"Loslegen","Everything you need to stay in control.":"Alles, was du brauchst, um den Überblick zu behalten.","Make your inventory smarter.":"Mache deine Bestandsverwaltung intelligenter.","Less guesswork. More control.":"Weniger Rätselraten. Mehr Kontrolle.","POWERFUL FEATURES":"LEISTUNGSSTARKE FUNKTIONEN","Inventory analytics":"Bestandsanalyse","Demand Forecasting":"Bedarfsprognose","Stock Alerts":"Bestandswarnungen","Product details":"Produktdetails","Product inventory":"Produktbestand","Product name":"Produktname","SKU / product code":"SKU / Produktcode","Category":"Kategorie","Quantity in stock":"Lagerbestand","Reorder threshold":"Nachbestellgrenze","Unit cost (₹)":"Stückkosten (₹)","Supplier":"Lieferant","Storage location":"Lagerort","Product notes":"Produktnotizen","Save changes":"Änderungen speichern","Add product":"Produkt hinzufügen","Remove item":"Artikel entfernen","Import CSV":"CSV importieren","Export CSV":"CSV exportieren","Search, sort, inspect, and maintain every product from one table.":"Suche, sortiere, prüfe und verwalte alle Produkte in einer Tabelle.","No products found":"Keine Produkte gefunden","No activity yet":"Noch keine Aktivitäten","Recent activity":"Letzte Aktivitäten","Low Stock":"Niedriger Bestand","In Stock":"Auf Lager","Stock value":"Bestandswert","Products tracked":"Erfasste Produkte","Current snapshot":"Aktueller Überblick","Forecasting & restock plan":"Prognose und Nachbestellplan","Forecast preview plus actionable replenishment suggestions.":"Prognosevorschau und konkrete Nachbestellvorschläge.","Review changes before importing":"Änderungen vor dem Import prüfen","Confirm and import":"Bestätigen und importieren","Cancel":"Abbrechen","Details":"Details","Edit product":"Produkt bearbeiten","Adjust stock":"Bestand anpassen","Clear filters":"Filter löschen","Status":"Status","Action":"Aktion","Notes":"Notizen","Close":"Schließen","Back to home ↑":"Zur Startseite ↑","Create Your Account":"Konto erstellen","Create your account":"Konto erstellen","Sign in with Google":"Mit Google anmelden","Sign in with Microsoft":"Mit Microsoft anmelden","Sign in with Apple":"Mit Apple anmelden","Password requirements:":"Passwortanforderungen:","Stay organized":"Organisiert bleiben","Know your stock.":"Kenne deinen Bestand.","Plan ahead":"Vorausplanen","Notice stock issues":"Bestandsprobleme erkennen","One clear view":"Eine klare Übersicht"},
    mr: {"Features":"वैशिष्ट्ये","Log In":"लॉग इन","Get Started":"सुरू करा","Add product":"उत्पादन जोडा","Product name":"उत्पादनाचे नाव","Category":"श्रेणी","Quantity in stock":"साठ्यातील प्रमाण","Supplier":"पुरवठादार","Save changes":"बदल जतन करा","Remove item":"वस्तू काढा","Import CSV":"CSV आयात करा","Export CSV":"CSV निर्यात करा","Cancel":"रद्द करा","Details":"तपशील","Edit product":"उत्पादन संपादित करा","Adjust stock":"साठा समायोजित करा","Recent activity":"अलीकडील क्रिया","Low Stock":"कमी साठा","In Stock":"साठ्यात उपलब्ध","Stock value":"साठ्याचे मूल्य","No products found":"उत्पादने आढळली नाहीत","No activity yet":"अद्याप कोणतीही क्रिया नाही","Status":"स्थिती","Action":"क्रिया","Close":"बंद करा","Sign in with Google":"Google ने साइन इन करा","Sign in with Microsoft":"Microsoft ने साइन इन करा","Sign in with Apple":"Apple ने साइन इन करा"},
    bn: {"Features":"বৈশিষ্ট্য","Log In":"লগ ইন","Get Started":"শুরু করুন","Add product":"পণ্য যোগ করুন","Product name":"পণ্যের নাম","Category":"বিভাগ","Quantity in stock":"স্টকে পরিমাণ","Supplier":"সরবরাহকারী","Save changes":"পরিবর্তন সংরক্ষণ করুন","Remove item":"আইটেম সরান","Import CSV":"CSV আমদানি করুন","Export CSV":"CSV রপ্তানি করুন","Cancel":"বাতিল","Details":"বিস্তারিত","Edit product":"পণ্য সম্পাদনা করুন","Adjust stock":"স্টক সমন্বয় করুন","Recent activity":"সাম্প্রতিক কার্যকলাপ","Low Stock":"কম স্টক","In Stock":"স্টকে আছে","Stock value":"স্টকের মূল্য","No products found":"কোনো পণ্য পাওয়া যায়নি","No activity yet":"এখনও কোনো কার্যকলাপ নেই","Status":"অবস্থা","Action":"কাজ","Close":"বন্ধ করুন","Sign in with Google":"Google দিয়ে সাইন ইন করুন","Sign in with Microsoft":"Microsoft দিয়ে সাইন ইন করুন","Sign in with Apple":"Apple দিয়ে সাইন ইন করুন"},
    ta: {"Features":"அம்சங்கள்","Log In":"உள்நுழை","Get Started":"தொடங்கவும்","Add product":"தயாரிப்பைச் சேர்","Product name":"தயாரிப்பு பெயர்","Category":"வகை","Quantity in stock":"கையிருப்பு அளவு","Supplier":"வழங்குநர்","Save changes":"மாற்றங்களைச் சேமி","Remove item":"பொருளை அகற்று","Import CSV":"CSV இறக்குமதி","Export CSV":"CSV ஏற்றுமதி","Cancel":"ரத்துசெய்","Details":"விவரங்கள்","Edit product":"தயாரிப்பைத் திருத்து","Adjust stock":"கையிருப்பைச் சரிசெய்","Recent activity":"சமீபத்திய செயல்பாடு","Low Stock":"குறைந்த இருப்பு","In Stock":"கையிருப்பில் உள்ளது","Stock value":"கையிருப்பு மதிப்பு","No products found":"தயாரிப்புகள் இல்லை","No activity yet":"செயல்பாடுகள் இல்லை","Status":"நிலை","Action":"செயல்","Close":"மூடு","Sign in with Google":"Google மூலம் உள்நுழை","Sign in with Microsoft":"Microsoft மூலம் உள்நுழை","Sign in with Apple":"Apple மூலம் உள்நுழை"},
    te: {"Features":"లక్షణాలు","Log In":"లాగిన్","Get Started":"ప్రారంభించండి","Add product":"ఉత్పత్తిని జోడించండి","Product name":"ఉత్పత్తి పేరు","Category":"వర్గం","Quantity in stock":"నిల్వలో పరిమాణం","Supplier":"సరఫరాదారు","Save changes":"మార్పులను సేవ్ చేయండి","Remove item":"వస్తువును తొలగించండి","Import CSV":"CSV దిగుమతి","Export CSV":"CSV ఎగుమతి","Cancel":"రద్దు","Details":"వివరాలు","Edit product":"ఉత్పత్తిని సవరించండి","Adjust stock":"నిల్వను సర్దుబాటు చేయండి","Recent activity":"ఇటీవలి కార్యకలాపాలు","Low Stock":"తక్కువ నిల్వ","In Stock":"నిల్వలో ఉంది","Stock value":"నిల్వ విలువ","No products found":"ఉత్పత్తులు కనబడలేదు","No activity yet":"ఇంకా కార్యకలాపాలు లేవు","Status":"స్థితి","Action":"చర్య","Close":"మూసివేయి","Sign in with Google":"Googleతో సైన్ ఇన్ చేయండి","Sign in with Microsoft":"Microsoftతో సైన్ ఇన్ చేయండి","Sign in with Apple":"Appleతో సైన్ ఇన్ చేయండి"},
    gu: {"Features":"સુવિધાઓ","Log In":"લૉગ ઇન","Get Started":"શરૂ કરો","Add product":"ઉત્પાદન ઉમેરો","Product name":"ઉત્પાદનનું નામ","Category":"શ્રેણી","Quantity in stock":"સ્ટોકમાં જથ્થો","Supplier":"સપ્લાયર","Save changes":"ફેરફારો સાચવો","Remove item":"વસ્તુ દૂર કરો","Import CSV":"CSV આયાત કરો","Export CSV":"CSV નિકાસ કરો","Cancel":"રદ કરો","Details":"વિગતો","Edit product":"ઉત્પાદન સંપાદિત કરો","Adjust stock":"સ્ટોક ગોઠવો","Recent activity":"તાજેતરની પ્રવૃત્તિ","Low Stock":"ઓછો સ્ટોક","In Stock":"સ્ટોકમાં ઉપલબ્ધ","Stock value":"સ્ટોકનું મૂલ્ય","No products found":"કોઈ ઉત્પાદન મળ્યું નથી","No activity yet":"હજુ કોઈ પ્રવૃત્તિ નથી","Status":"સ્થિતિ","Action":"ક્રિયા","Close":"બંધ કરો","Sign in with Google":"Google સાથે સાઇન ઇન કરો","Sign in with Microsoft":"Microsoft સાથે સાઇન ઇન કરો","Sign in with Apple":"Apple સાથે સાઇન ઇન કરો"},
    kn: {"Features":"ವೈಶಿಷ್ಟ್ಯಗಳು","Log In":"ಲಾಗಿನ್","Get Started":"ಪ್ರಾರಂಭಿಸಿ","Add product":"ಉತ್ಪನ್ನ ಸೇರಿಸಿ","Product name":"ಉತ್ಪನ್ನದ ಹೆಸರು","Category":"ವರ್ಗ","Quantity in stock":"ಸ್ಟಾಕ್‌ನಲ್ಲಿರುವ ಪ್ರಮಾಣ","Supplier":"ಪೂರೈಕೆದಾರ","Save changes":"ಬದಲಾವಣೆಗಳನ್ನು ಉಳಿಸಿ","Remove item":"ವಸ್ತುವನ್ನು ತೆಗೆದುಹಾಕಿ","Import CSV":"CSV ಆಮದು","Export CSV":"CSV ರಫ್ತು","Cancel":"ರದ್ದುಮಾಡಿ","Details":"ವಿವರಗಳು","Edit product":"ಉತ್ಪನ್ನ ಸಂಪಾದಿಸಿ","Adjust stock":"ಸ್ಟಾಕ್ ಹೊಂದಿಸಿ","Recent activity":"ಇತ್ತೀಚಿನ ಚಟುವಟಿಕೆ","Low Stock":"ಕಡಿಮೆ ಸ್ಟಾಕ್","In Stock":"ಸ್ಟಾಕ್‌ನಲ್ಲಿದೆ","Stock value":"ಸ್ಟಾಕ್ ಮೌಲ್ಯ","No products found":"ಉತ್ಪನ್ನಗಳು ಕಂಡುಬಂದಿಲ್ಲ","No activity yet":"ಇನ್ನೂ ಚಟುವಟಿಕೆ ಇಲ್ಲ","Status":"ಸ್ಥಿತಿ","Action":"ಕ್ರಿಯೆ","Close":"ಮುಚ್ಚಿ","Sign in with Google":"Google ಮೂಲಕ ಲಾಗಿನ್","Sign in with Microsoft":"Microsoft ಮೂಲಕ ಲಾಗಿನ್","Sign in with Apple":"Apple ಮೂಲಕ ಲಾಗಿನ್"},
    ml: {"Features":"സവിശേഷതകൾ","Log In":"ലോഗിൻ","Get Started":"ആരംഭിക്കുക","Add product":"ഉൽപ്പന്നം ചേർക്കുക","Product name":"ഉൽപ്പന്നത്തിന്റെ പേര്","Category":"വിഭാഗം","Quantity in stock":"സ്റ്റോക്കിലുള്ള അളവ്","Supplier":"വിതരണക്കാരൻ","Save changes":"മാറ്റങ്ങൾ സംരക്ഷിക്കുക","Remove item":"ഇനം നീക്കം ചെയ്യുക","Import CSV":"CSV ഇറക്കുമതി","Export CSV":"CSV കയറ്റുമതി","Cancel":"റദ്ദാക്കുക","Details":"വിശദാംശങ്ങൾ","Edit product":"ഉൽപ്പന്നം തിരുത്തുക","Adjust stock":"സ്റ്റോക്ക് ക്രമീകരിക്കുക","Recent activity":"സമീപകാല പ്രവർത്തനം","Low Stock":"കുറഞ്ഞ സ്റ്റോക്ക്","In Stock":"സ്റ്റോക്കിലുണ്ട്","Stock value":"സ്റ്റോക്കിന്റെ മൂല്യം","No products found":"ഉൽപ്പന്നങ്ങളൊന്നും കണ്ടെത്തിയില്ല","No activity yet":"ഇതുവരെ പ്രവർത്തനങ്ങളില്ല","Status":"നില","Action":"പ്രവർത്തനം","Close":"അടയ്ക്കുക","Sign in with Google":"Google ഉപയോഗിച്ച് ലോഗിൻ ചെയ്യുക","Sign in with Microsoft":"Microsoft ഉപയോഗിച്ച് ലോഗിൻ ചെയ്യുക","Sign in with Apple":"Apple ഉപയോഗിച്ച് ലോഗിൻ ചെയ്യുക"},
    pa: {"Features":"ਵਿਸ਼ੇਸ਼ਤਾਵਾਂ","Log In":"ਲੌਗ ਇਨ","Get Started":"ਸ਼ੁਰੂ ਕਰੋ","Add product":"ਉਤਪਾਦ ਸ਼ਾਮਲ ਕਰੋ","Product name":"ਉਤਪਾਦ ਦਾ ਨਾਮ","Category":"ਸ਼੍ਰੇਣੀ","Quantity in stock":"ਸਟਾਕ ਵਿੱਚ ਮਾਤਰਾ","Supplier":"ਸਪਲਾਇਰ","Save changes":"ਬਦਲਾਅ ਸੰਭਾਲੋ","Remove item":"ਆਈਟਮ ਹਟਾਓ","Import CSV":"CSV ਆਯਾਤ ਕਰੋ","Export CSV":"CSV ਨਿਰਯਾਤ ਕਰੋ","Cancel":"ਰੱਦ ਕਰੋ","Details":"ਵੇਰਵੇ","Edit product":"ਉਤਪਾਦ ਸੋਧੋ","Adjust stock":"ਸਟਾਕ ਬਦਲੋ","Recent activity":"ਹਾਲੀਆ ਗਤੀਵਿਧੀ","Low Stock":"ਘੱਟ ਸਟਾਕ","In Stock":"ਸਟਾਕ ਵਿੱਚ","Stock value":"ਸਟਾਕ ਦਾ ਮੁੱਲ","No products found":"ਕੋਈ ਉਤਪਾਦ ਨਹੀਂ ਮਿਲਿਆ","No activity yet":"ਹਾਲੇ ਕੋਈ ਗਤੀਵਿਧੀ ਨਹੀਂ","Status":"ਸਥਿਤੀ","Action":"ਕਾਰਵਾਈ","Close":"ਬੰਦ ਕਰੋ","Sign in with Google":"Google ਨਾਲ ਸਾਈਨ ਇਨ ਕਰੋ","Sign in with Microsoft":"Microsoft ਨਾਲ ਸਾਈਨ ਇਨ ਕਰੋ","Sign in with Apple":"Apple ਨਾਲ ਸਾਈਨ ਇਨ ਕਰੋ"},
    ur: {"Features":"خصوصیات","Log In":"لاگ اِن","Get Started":"شروع کریں","Add product":"پروڈکٹ شامل کریں","Product name":"پروڈکٹ کا نام","Category":"زمرہ","Quantity in stock":"اسٹاک میں مقدار","Supplier":"سپلائر","Save changes":"تبدیلیاں محفوظ کریں","Remove item":"آئٹم ہٹائیں","Import CSV":"CSV درآمد کریں","Export CSV":"CSV برآمد کریں","Cancel":"منسوخ کریں","Details":"تفصیلات","Edit product":"پروڈکٹ میں ترمیم کریں","Adjust stock":"اسٹاک ایڈجسٹ کریں","Recent activity":"حالیہ سرگرمی","Low Stock":"کم اسٹاک","In Stock":"اسٹاک میں موجود","Stock value":"اسٹاک کی قدر","No products found":"کوئی پروڈکٹ نہیں ملی","No activity yet":"ابھی کوئی سرگرمی نہیں","Status":"حیثیت","Action":"عمل","Close":"بند کریں","Sign in with Google":"Google سے لاگ اِن کریں","Sign in with Microsoft":"Microsoft سے لاگ اِن کریں","Sign in with Apple":"Apple سے لاگ اِن کریں"}
  };
  const translateUi = (root) => {
    if (!root) return;
    const dictionary = { ...(translations[language] || {}), ...(uiTranslations[language] || {}) };
    const reverse = Object.fromEntries(Object.entries(dictionary).map(([en, translated]) => [translated, en]));
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    nodes.forEach((node) => {
      const current = node.nodeValue;
      const trimmed = current.trim();
      if (!trimmed) return;
      const original = translatedNodeOriginals.get(node) || reverse[trimmed] || trimmed;
      translatedNodeOriginals.set(node, original);
      const translated = language === "en" ? original : (dictionary[original] || original);
      if (translated !== trimmed) node.nodeValue = current.replace(trimmed, translated);
    });
    root.querySelectorAll("input[placeholder], textarea[placeholder], button[aria-label], button[title], [aria-label]").forEach((el) => {
      ["placeholder", "aria-label", "title"].forEach((attr) => {
        const value = el.getAttribute(attr);
        if (!value) return;
        const storeKey = `${attr}:${value}`;
        const originals = el.__smartStockI18nOriginals || (el.__smartStockI18nOriginals = {});
        const original = originals[attr] || reverse[value] || value;
        originals[attr] = original;
        const translated = language === "en" ? original : (dictionary[original] || original);
        if (translated !== value) el.setAttribute(attr, translated);
      });
    });
  };
  useEffect(() => {
    localStorage.setItem("smartstock-language", language);
    document.documentElement.lang = language;
    document.documentElement.dir = language === "ur" ? "rtl" : "ltr";
    const root = document.getElementById("root");
    if (!root) return;
    let scheduled = false;
    const apply = () => {
      scheduled = false;
      translateUi(root);
    };
    apply();
    const observer = new MutationObserver(() => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(apply);
    });
    observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["placeholder", "aria-label", "title"] });
    return () => observer.disconnect();
  }, [language]);

  // Remove the old preloaded sample products from both saved and first-run inventory.
  const isPreloadedSampleProduct = (item) => {
    const name = String(item?.name || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, " ");
    return name === "webcam hd" || name === "desk lamp";
  };

  // INVENTORY STATE: current product list, initially restored from browser storage.
  const [inventoryItems, setInventoryItemsRaw] = useState(() => {
    try {
      // One-time reset: clear every previously saved inventory record. The
      // marker prevents this reset from running again on later page refreshes.
      const resetMarker = "smartstock-inventory-cleared-v1";
      if (localStorage.getItem(resetMarker) !== "done") {
        localStorage.removeItem("smartstock-inventory");
        localStorage.setItem(resetMarker, "done");
        return [];
      }

      const savedInventory = localStorage.getItem("smartstock-inventory");
      if (savedInventory !== null) {
        const parsedInventory = JSON.parse(savedInventory);
        if (Array.isArray(parsedInventory)) {
          return normalizeInventoryRecords(parsedInventory.filter((item) => !isPreloadedSampleProduct(item)));
        }
      }
    } catch (storageError) {
      console.warn("Could not load or reset saved SmartStock inventory:", storageError);
    }
    return [];
  });

  // All inventory writes pass through one normalizer so IDs remain unique.
  const setInventoryItems = (nextValue) => {
    setInventoryItemsRaw((current) => {
      const next = typeof nextValue === "function" ? nextValue(current) : nextValue;
      return normalizeInventoryRecords((Array.isArray(next) ? next : []).filter((item) => !isPreloadedSampleProduct(item)));
    });
  };

  // Keep inventory in sync between tabs and persist every committed change.
  // A storage event updates this tab when another SmartStock tab saves newer data.
  useEffect(() => {
    const handleInventoryStorage = (event) => {
      if (event.key !== "smartstock-inventory" || !event.newValue) return;
      try {
        const parsedInventory = JSON.parse(event.newValue);
        if (Array.isArray(parsedInventory)) setInventoryItems(parsedInventory.filter((item) => !isPreloadedSampleProduct(item)));
      } catch (storageError) {
        console.warn("Could not sync SmartStock inventory from another tab:", storageError);
      }
    };

    window.addEventListener("storage", handleInventoryStorage);
    return () => window.removeEventListener("storage", handleInventoryStorage);
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem("smartstock-inventory", JSON.stringify(inventoryItems));
    } catch (storageError) {
      console.warn("Could not save SmartStock inventory in this browser:", storageError);
    }
  }, [inventoryItems]);

  // TEMPORARY DIAGNOSTIC: confirms the inventory state that React committed
  // after an edit. Remove after the stale-table issue is identified.
  useEffect(() => {
    console.log("[SmartStock diagnostic] inventory state committed", {
      count: inventoryItems.length,
      records: inventoryItems.map((item) => ({
        id: item.id,
        name: item.name,
        sku: item.sku,
        quantity: item.quantity
      }))
    });
  }, [inventoryItems]);
  const [inventorySearch, setInventorySearch] = useState("");
  const [inventoryFilter, setInventoryFilter] = useState("all");
  const [inventorySort, setInventorySort] = useState({ key: "name", direction: "asc" });
  const [selectedInventoryIds, setSelectedInventoryIds] = useState([]);
  const [inventoryPage, setInventoryPage] = useState(1);
  const INVENTORY_PAGE_SIZE = 10;
  const [selectedProductId, setSelectedProductId] = useState(null);
  const [editingProductId, setEditingProductId] = useState(null);
  const [showProductForm, setShowProductForm] = useState(false);
  const [productDraft, setProductDraft] = useState({ name: "", sku: "", category: "General", quantity: "", reorderAt: "5", unitCost: "", supplier: "", location: "", description: "", imageUrl: "" });
  const [inventoryNotice, setInventoryNotice] = useState("");
  const [inventoryMergeNotice, setInventoryMergeNotice] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("smartstock-inventory") || "[]");
      return describeInventoryMerge(mergeInventoryRecordsDetailed(saved));
    } catch (_) { return ""; }
  });
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [csvReview, setCsvReview] = useState(null);
  const [csvReviewFile, setCsvReviewFile] = useState("");
  // Restore the last imported forecasting dataset on refresh. Without this,
  // the persistence effect below would overwrite saved rows with an empty array.
  // SALES HISTORY: imported historical sales records used by the forecasting model.
  const [salesHistory, setSalesHistory] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("smartstock-sales-history") || "null");
      return expandSalesHistory(saved);
    } catch (error) {
      console.warn("Could not restore saved sales history:", error);
      return [];
    }
  });
  const [salesHistoryReady, setSalesHistoryReady] = useState(false);
  const [salesImportNotice, setSalesImportNotice] = useState("");
  const [salesImportFile, setSalesImportFile] = useState("");

  // Large forecasting CSVs exceed the browser's ~5 MB localStorage limit.
  // IndexedDB is designed for datasets of this size and survives refreshes.
  useEffect(() => {
    if (!window.indexedDB) { setSalesHistoryReady(true); return; }
    let cancelled = false;
    const request = window.indexedDB.open("smartstock-data", 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("datasets")) db.createObjectStore("datasets");
    };
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction("datasets", "readonly");
      const getRequest = tx.objectStore("datasets").get("sales-history");
      getRequest.onsuccess = () => {
        if (!cancelled && getRequest.result && Array.isArray(getRequest.result.rows)) {
          const restored = expandSalesHistory(getRequest.result);
          setSalesHistory(restored);
        }
        if (!cancelled) setSalesHistoryReady(true);
        db.close();
      };
      getRequest.onerror = () => { if (!cancelled) setSalesHistoryReady(true); db.close(); };
    };
    request.onerror = () => { if (!cancelled) setSalesHistoryReady(true); };
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!salesHistoryReady) return;
    const products = Array.from(new Set(salesHistory.map(record => record.productId)));
    const stores = Array.from(new Set(salesHistory.map(record => record.storeId)));
    const productIndex = new Map(products.map((value, index) => [value, index]));
    const storeIndex = new Map(stores.map((value, index) => [value, index]));
    const compact = {
      format: 1, products, stores,
      rows: salesHistory.map(record => [
        productIndex.get(record.productId), storeIndex.get(record.storeId), record.date,
        Number(record.salesQuantity || 0), Number(record.sellPrice || 0),
        Number(record.lag1 || 0), Number(record.lag7 || 0), Number(record.lag28 || 0),
        Number(record.rolling7 || 0), Number(record.rolling28 || 0), Number(record.wday || 0),
        Number(record.month || 0), Number(record.weekend || 0), record.split || "train"
      ])
    };
    if (!window.indexedDB) {
      try { localStorage.setItem("smartstock-sales-history", JSON.stringify(compact)); }
      catch (error) { setSalesImportNotice("This browser cannot save the full sales dataset. Please use a browser with IndexedDB enabled."); }
      return;
    }
    const request = window.indexedDB.open("smartstock-data", 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains("datasets")) request.result.createObjectStore("datasets");
    };
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction("datasets", "readwrite");
      tx.objectStore("datasets").put(compact, "sales-history");
      tx.oncomplete = () => db.close();
      tx.onerror = () => { db.close(); setSalesImportNotice("Sales data could not be saved. Check available browser storage and try again."); };
    };
    request.onerror = () => setSalesImportNotice("Could not open browser storage for the sales dataset.");
  }, [salesHistory, salesHistoryReady]);

  // ACTIVITY LOG: recent actions and updates displayed in the app.
  const [activityLog, setActivityLog] = useState([]);



  /*

    login

    enroll-phone

    verify-phone

    mfa-login

    dashboard

  */



  // ==========================================

  // UI

  // ==========================================



  const [error, setError] = useState("");

  const [message, setMessage] = useState("");

  const [loading, setLoading] = useState(false);

  // Restore an existing Firebase session after a browser refresh.
  // Users who have not verified their email are not sent into the workspace.
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      if (!user || !user.emailVerified) return;

      setCurrentUser(user);
      const enrolledFactors = multiFactor(user).enrolledFactors;
      setScreen(enrolledFactors.length > 0 ? "dashboard" : "enroll-phone");
    });

    return unsubscribe;
  }, []);

  // ==========================================
  // THEME
  // ==========================================

  const [theme, setTheme] = useState(() =>
    localStorage.getItem("smartstock-theme") || "light"
  );

  useEffect(() => {
    localStorage.setItem("smartstock-theme", theme);
    document.documentElement.classList.toggle("dark-mode", theme === "dark");
    document.body.classList.toggle("dark-mode", theme === "dark");
  }, [theme]);

  // Reveal welcome-page sections on entry and hide them again when they leave the viewport.
  useEffect(() => {
    const revealItems = document.querySelectorAll(
      ".welcome-value-strip, .welcome-section, .welcome-cta, .mobile-value-strip, .mobile-section"
    );

    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      revealItems.forEach((item) => item.classList.add("scroll-revealed"));
      return;
    }

    if (!("IntersectionObserver" in window)) {
      revealItems.forEach((item) => item.classList.add("scroll-revealed"));
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          entry.target.classList.toggle("scroll-revealed", entry.isIntersecting);
        });
      },
      { threshold: 0.18, rootMargin: "0px 0px -45px 0px" }
    );

    revealItems.forEach((item) => {
      item.classList.add("scroll-reveal");
      observer.observe(item);
    });

    return () => observer.disconnect();
  }, [screen]);

  // ==========================================
  // LOGIN CAPTCHA
  // ==========================================

  const [captchaText, setCaptchaText] = useState("");
  const [captchaInput, setCaptchaInput] = useState("");
  const [showCaptchaModal, setShowCaptchaModal] = useState(false);
  const [captchaAction, setCaptchaAction] = useState(null);

  const generateCaptcha = () => {
    const characters = "ABCDEFGHJKLMNPQRSTUVWXYZ";
    let value = "";
    for (let i = 0; i < 5; i++) {
      value += characters.charAt(Math.floor(Math.random() * characters.length));
    }
    setCaptchaText(value);
    setCaptchaInput("");
  };

  useEffect(() => {
    generateCaptcha();
  }, []);

  const validateCaptcha = () => {
    if (!captchaInput.trim()) {
      setError("Please enter the letters shown in the CAPTCHA.");
      return false;
    }

    if (captchaInput.trim().toUpperCase() !== captchaText) {
      setError("Incorrect CAPTCHA. Please try again.");
      generateCaptcha();
      return false;
    }

    return true;
  };

  const openCaptcha = (action) => {
    setError("");
    setMessage("");
    setCaptchaAction(action);
    generateCaptcha();
    setShowCaptchaModal(true);
  };

  const closeCaptcha = () => {
    if (!loading) {
      setShowCaptchaModal(false);
      setCaptchaAction(null);
      setCaptchaInput("");
    }
  };

  const handleCaptchaSubmit = async (e) => {
    e.preventDefault();

    if (!validateCaptcha()) {
      return;
    }

    const action = captchaAction;
    setShowCaptchaModal(false);
    setCaptchaInput("");
    setCaptchaAction(null);

    if (action === "login") {
      await handleLogin();
    } else if (action?.startsWith("social:")) {
      await handleSocialLogin(action.replace("social:", ""));
    }
  };



  // ==========================================

  // RECAPTCHA

  // ==========================================



  const recaptchaVerifier = useRef(null);



  const createRecaptcha = (containerId) => {

    if (recaptchaVerifier.current) {
      return recaptchaVerifier.current;
    }

    // Clear any stale widget markup before Firebase creates a new verifier.
    const container = document.getElementById(containerId);
    if (container) container.replaceChildren();

    recaptchaVerifier.current =
      new RecaptchaVerifier(
        auth,
        containerId,

        {

          size: "normal",



          callback: () => {

            console.log("reCAPTCHA completed");

          },



          "expired-callback": () => {

            setError(

              "reCAPTCHA expired. Please try again."

            );

          },

        }

      );



    return recaptchaVerifier.current;

  };



  const resetRecaptcha = () => {

    if (recaptchaVerifier.current) {

      recaptchaVerifier.current.clear();

      recaptchaVerifier.current = null;

    }

  };



  // ==========================================

  // SIGN UP

  // ==========================================



  const handleSignup = async (e) => {

    e.preventDefault();



    setError("");

    setMessage("");

    setLoading(true);



    try {

      if (password.length < 6) {
        setError("Password must be at least 6 characters long.");
        setLoading(false);
        return;
      }

      if (!/[A-Z]/.test(password)) {
        setError("Password must contain at least one capital letter.");
        setLoading(false);
        return;
      }

      if (!/[0-9]/.test(password)) {
        setError("Password must contain at least one number.");
        setLoading(false);
        return;
      }

      if (password !== confirmPassword) {

        setError("Passwords do not match.");

        setLoading(false);

        return;

      }



      const userCredential =

        await createUserWithEmailAndPassword(

          auth,

          email,

          password

        );



      // Send email verification

      await sendEmailVerification(

        userCredential.user

      );



      setMessage(

        "Account created! Check your email and verify your email address before signing in."

      );



      // Sign out until email is verified

      await signOut(auth);



      // Clear form

      setEmail("");

      setPassword("");

      setConfirmPassword("");



      setShowPassword(false);

      setShowConfirmPassword(false);

    } catch (err) {

      console.error(err);



      if (

        err.code === "auth/email-already-in-use"

      ) {

        setError(

          "This email is already registered. Please sign in."

        );

      } else if (

        err.code === "auth/weak-password"

      ) {

        setError(

          "Password should be at least 6 characters."

        );

      } else if (

        err.code === "auth/invalid-email"

      ) {

        setError(

          "Please enter a valid email address."

        );

      } else {

        setError(

          "Unable to create account. Please try again."

        );

      }

    }



    setLoading(false);

  };



  // ==========================================

  // LOGIN

  // ==========================================



  const handleLogin = async () => {

    setError("");

    setMessage("");

    setLoading(true);



    try {

      const userCredential =

        await signInWithEmailAndPassword(

          auth,

          email,

          password

        );



      const user = userCredential.user;



      // ----------------------------------------

      // EMAIL VERIFICATION

      // ----------------------------------------



      if (!user.emailVerified) {

        setError(

          "Please verify your email before continuing."

        );



        await signOut(auth);



        setLoading(false);

        return;

      }



      setCurrentUser(user);



      // ----------------------------------------

      // CHECK MFA

      // ----------------------------------------



      const enrolledFactors =

        multiFactor(user).enrolledFactors;



      if (enrolledFactors.length === 0) {

        // User has no MFA yet

        setScreen("enroll-phone");

      } else {

        // User already has MFA

        setScreen("dashboard");

      }

    } catch (err) {

      console.error(err);



      // ----------------------------------------

      // MFA REQUIRED

      // ----------------------------------------



      if (

        err.code ===

        "auth/multi-factor-auth-required"

      ) {

        const resolver =

          getMultiFactorResolver(

            auth,

            err

          );



        setMfaResolver(resolver);



        setScreen("mfa-login");

      }



      // ----------------------------------------

      // INVALID LOGIN

      // ----------------------------------------



      else if (

        err.code === "auth/invalid-credential" ||

        err.code ===

          "auth/invalid-login-credentials"

      ) {

        setError(

          "Invalid email or password."

        );

      }



      // ----------------------------------------

      // TOO MANY REQUESTS

      // ----------------------------------------



      else if (

        err.code ===

        "auth/too-many-requests"

      ) {

        setError(

          "Too many attempts. Please wait and try again."

        );

      }



      else {

        setError(

          "Something went wrong. Please try again."

        );

      }

    }



    setLoading(false);

  };



  // ==========================================

  // ==========================================
  // FORGOT PASSWORD
  // ==========================================

  const handleForgotPassword = async () => {
    setError("");
    setMessage("");

    if (!email) {
      setError("Please enter your email address first.");
      return;
    }

    setLoading(true);

    try {
      await sendPasswordResetEmail(auth, email);

      setMessage(
        "Password reset email sent! Check your inbox and follow the instructions."
      );
    } catch (err) {
      console.error(err);

      if (err.code === "auth/invalid-email") {
        setError("Please enter a valid email address.");
      } else if (err.code === "auth/user-not-found") {
        setError("No account found with this email address.");
      } else if (err.code === "auth/too-many-requests") {
        setError("Too many attempts. Please wait and try again.");
      } else {
        setError("Unable to send password reset email. Please try again.");
      }
    }

    setLoading(false);
  };

  // ==========================================
  // SOCIAL SIGN IN
  // ==========================================

  const handleSocialLogin = async (providerType) => {
    setError("");
    setMessage("");
    setLoading(true);

    try {
      let provider;

      if (providerType === "google") {
        provider = new GoogleAuthProvider();

        provider.setCustomParameters({
          prompt: "select_account",
        });
      } else if (providerType === "microsoft") {
        provider = new OAuthProvider("microsoft.com");
      } else {
        provider = new OAuthProvider("apple.com");
        provider.addScope("email");
        provider.addScope("name");
      }

      const userCredential = await signInWithPopup(
        auth,
        provider
      );

      const user = userCredential.user;
      setCurrentUser(user);

      const enrolledFactors =
        multiFactor(user).enrolledFactors;

      if (enrolledFactors.length === 0) {
        setScreen("enroll-phone");
      } else {
        setScreen("dashboard");
      }
    } catch (err) {
      console.error(err);
      generateCaptcha();

      if (
        err.code ===
        "auth/multi-factor-auth-required"
      ) {
        const resolver = getMultiFactorResolver(
          auth,
          err
        );

        setMfaResolver(resolver);
        setScreen("mfa-login");
      } else if (
        err.code === "auth/popup-closed-by-user" ||
        err.code === "auth/cancelled-popup-request"
      ) {
        setError("Sign-in was cancelled.");
      } else if (
        err.code === "auth/account-exists-with-different-credential"
      ) {
        setError(
          "An account already exists with this email using a different sign-in method."
        );
      } else if (err.code === "auth/popup-blocked") {
        setError(
          "The sign-in popup was blocked. Please allow popups and try again."
        );
      } else {
        setError(
          err.message ||
            "Unable to sign in. Please try again."
        );
      }
    }

    setLoading(false);
  };

  // ==========================================
  // SEND PHONE MFA ENROLLMENT CODE
  // ==========================================

  const sendEnrollmentCode = async () => {

    setError("");

    setMessage("");

    setLoading(true);



    try {

      if (!phoneNumber) {

        setError(

          "Please enter the test phone number."

        );



        setLoading(false);

        return;

      }



      if (!phoneNumber.startsWith("+")) {

        setError(

          "Enter the phone number with country code."

        );



        setLoading(false);

        return;

      }



      if (!currentUser) {

        setError(

          "Your login session expired. Please sign in again."

        );



        setLoading(false);

        return;

      }



      // ----------------------------------------

      // REAUTHENTICATE

      // ----------------------------------------



      const credential =

        EmailAuthProvider.credential(

          currentUser.email,

          password

        );



      await reauthenticateWithCredential(

        currentUser,

        credential

      );



      // ----------------------------------------

      // GET MFA SESSION

      // ----------------------------------------



      const mfaSession =

        await multiFactor(

          currentUser

        ).getSession();



      // ----------------------------------------

      // RECAPTCHA

      // ----------------------------------------



      const verifier =

        createRecaptcha("recaptcha-enroll-container");



      // ----------------------------------------

      // PHONE MFA OPTIONS

      // ----------------------------------------



      const phoneInfoOptions = {

        phoneNumber: phoneNumber,

        session: mfaSession,

      };



      // ----------------------------------------

      // SEND CODE

      // ----------------------------------------



      const provider =

        new PhoneAuthProvider(auth);



      const id =

        await provider.verifyPhoneNumber(

          phoneInfoOptions,

          verifier

        );



      setVerificationId(id);



      setMessage(

        "Verification code ready. Because this is a Firebase test number, no real SMS is sent."

      );



      setScreen("verify-phone");

    } catch (err) {

      console.error(err);



      setError(

        err.message ||

          "Unable to start phone verification."

      );



      resetRecaptcha();

    }



    setLoading(false);

  };



  // ==========================================

  // COMPLETE PHONE MFA ENROLLMENT

  // ==========================================



  const completeEnrollment = async (e) => {

    e.preventDefault();



    setError("");

    setMessage("");

    setLoading(true);



    try {

      if (!verificationId) {

        setError(

          "Verification session expired. Please request a new code."

        );



        setLoading(false);

        return;

      }



      if (!verificationCode) {

        setError(

          "Please enter the verification code."

        );



        setLoading(false);

        return;

      }



      // ----------------------------------------

      // CREATE PHONE CREDENTIAL

      // ----------------------------------------



      const phoneCredential =

        PhoneAuthProvider.credential(

          verificationId,

          verificationCode

        );



      // ----------------------------------------

      // CREATE MFA ASSERTION

      // ----------------------------------------



      const assertion =

        PhoneMultiFactorGenerator.assertion(

          phoneCredential

        );



      // ----------------------------------------

      // ENROLL PHONE

      // ----------------------------------------



      await multiFactor(

        currentUser

      ).enroll(

        assertion,

        "SmartStock phone"

      );



      setMessage(

        "Two-step verification enabled successfully! 🎉"

      );



      setPhoneNumber("");

      setVerificationCode("");

      setVerificationId(null);



      resetRecaptcha();



      setScreen("dashboard");

    } catch (err) {

      console.error(err);



      if (

        err.code ===

        "auth/invalid-verification-code"

      ) {

        setError(

          "Incorrect verification code."

        );

      } else if (

        err.code ===

        "auth/code-expired"

      ) {

        setError(

          "The verification code has expired."

        );

      } else {

        setError(

          err.message ||

            "Unable to enable two-step verification."

        );

      }

    }



    setLoading(false);

  };



  // ==========================================

  // SEND MFA LOGIN CODE

  // ==========================================



  const sendMfaLoginCode = async () => {

    setError("");

    setMessage("");

    setLoading(true);



    try {

      if (!mfaResolver) {

        setError(

          "MFA session expired. Please sign in again."

        );



        setLoading(false);

        return;

      }



      // Find phone factor

      const phoneHint =

        mfaResolver.hints.find(

          (hint) =>

            hint.factorId ===

            PhoneMultiFactorGenerator.FACTOR_ID

        );



      if (!phoneHint) {

        setError(

          "No phone MFA factor was found."

        );



        setLoading(false);

        return;

      }



      // ----------------------------------------

      // RECAPTCHA

      // ----------------------------------------



      const verifier =

        createRecaptcha("recaptcha-login-container");



      // ----------------------------------------

      // MFA LOGIN: complete the second authentication step during sign-in.
  // MFA LOGIN OPTIONS

      // ----------------------------------------



      const phoneInfoOptions = {

        multiFactorHint: phoneHint,

        session: mfaResolver.session,

      };



      // ----------------------------------------

      // SEND CODE

      // ----------------------------------------



      const provider =

        new PhoneAuthProvider(auth);



      const id =

        await provider.verifyPhoneNumber(

          phoneInfoOptions,

          verifier

        );



      setVerificationId(id);



      setMessage(

        "Enter the Firebase test verification code."

      );

    } catch (err) {

      console.error(err);



      setError(

        err.message ||

          "Unable to send verification code."

      );



      resetRecaptcha();

    }



    setLoading(false);

  };



  // ==========================================

  // COMPLETE MFA LOGIN

  // ==========================================



  const completeMfaLogin = async (e) => {

    e.preventDefault();



    setError("");

    setMessage("");

    setLoading(true);



    try {

      if (!verificationId) {

        setError(

          "Please request a verification code first."

        );



        setLoading(false);

        return;

      }



      const phoneCredential =

        PhoneAuthProvider.credential(

          verificationId,

          verificationCode

        );



      const assertion =

        PhoneMultiFactorGenerator.assertion(

          phoneCredential

        );



      await mfaResolver.resolveSignIn(

        assertion

      );



      setMessage(

        "Login successful! Welcome to SmartStock."

      );



      setVerificationCode("");

      setVerificationId(null);



      resetRecaptcha();



      setScreen("dashboard");

    } catch (err) {

      console.error(err);



      if (

        err.code ===

        "auth/invalid-verification-code"

      ) {

        setError(

          "Incorrect verification code."

        );

      } else if (

        err.code ===

        "auth/code-expired"

      ) {

        setError(

          "Verification code expired."

        );

      } else {

        setError(

          err.message ||

            "Unable to complete two-step verification."

        );

      }

    }



    setLoading(false);

  };



  // ==========================================

  // LOGOUT

  // ==========================================



  const handleLogout = async () => {

    await signOut(auth);



    resetRecaptcha();



    setCurrentUser(null);

    setMfaResolver(null);



    setEmail("");

    setPassword("");

    setConfirmPassword("");



    setPhoneNumber("");

    setVerificationCode("");

    setVerificationId(null);



    setError("");

    setMessage("");



    setShowPassword(false);

    setShowConfirmPassword(false);



    setScreen("login");

  };



  // ==========================================

  // SWITCH LOGIN / SIGNUP

  // ==========================================



  const switchMode = () => {

    setIsSignup(!isSignup);



    setEmail("");

    setPassword("");

    setConfirmPassword("");



    setError("");

    setMessage("");



    setShowPassword(false);

    setShowConfirmPassword(false);

    setCaptchaInput("");
    if (!isSignup) {
      generateCaptcha();
    }

  };



  // ==================================================

  // ==================================================
  // WELCOME PAGE: public landing page and feature introduction.
  // WELCOME / LANDING PAGE
  // ==================================================

  const openLogin = () => {
    setPreviousScreen(screen);
    setIsSignup(false);
    setError("");
    setMessage("");
    setScreen("login");
  };

  const openSignup = () => {
    setPreviousScreen(screen);
    setIsSignup(true);
    setError("");
    setMessage("");
    setScreen("login");
  };

  const goBack = () => {
    setError("");
    setMessage("");
    setEmail("");
    setPassword("");
    setConfirmPassword("");
    setShowPassword(false);
    setShowConfirmPassword(false);
    setCaptchaInput("");
    setIsSignup(false);
    setScreen(previousScreen || "welcome");
  };

  const scrollToSection = (id) => {
    document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };


  const featurePages = {
    "feature-inventory": {
      number: "01", eyebrow: "ORGANIZE", icon: "📦", title: "Smart Inventory",
      intro: "Keep products, stock levels, and inventory details organized in one clear workspace.",
      benefits: ["Find product information quickly", "Keep stock levels visible", "Make inventory updates easier to manage"],
      steps: ["Add and organize products", "Review available stock", "Update quantities as inventory changes"],
      note: "Use this space to plan how your inventory workflow should work. Product records and stock data will come from your connected inventory system when those features are wired in."
    },
    "feature-forecasting": {
      number: "02", eyebrow: "ANTICIPATE", icon: "📈", title: "Demand Forecasting",
      intro: "Use historical sales patterns to understand possible demand and plan stock more confidently.",
      benefits: ["Review demand patterns over time", "Prepare for possible changes in demand", "Use sales history to support restocking decisions"],
      steps: ["Collect reliable sales history", "Compare patterns across time periods", "Use the trend as one input for planning"],
      note: "Forecasts depend on available historical data. This page explains the workflow; it does not display live predictions until a forecasting model is connected."
    },
    "feature-alerts": {
      number: "03", eyebrow: "RESPOND", icon: "🚨", title: "Stock Alerts",
      intro: "Bring products that may need attention into focus, so you can prioritize the next action.",
      benefits: ["Identify products below a chosen threshold", "Prioritize replenishment work", "Reduce the chance of overlooking stock issues"],
      steps: ["Set a minimum stock level", "Check products approaching that level", "Review and resolve flagged items"],
      note: "This is an informational preview. Live alerts require real product quantities and configured stock thresholds."
    },
    "feature-insights": {
      number: "04", eyebrow: "UNDERSTAND", icon: "📊", title: "Data Insights",
      intro: "Turn inventory information into useful context for your next business decision.",
      benefits: ["Review inventory patterns in one place", "Compare stock and demand signals", "Make decisions with clearer context"],
      steps: ["Bring inventory and sales data together", "Look for meaningful patterns", "Use findings to guide your next action"],
      note: "Insights shown here describe the workflow. Live metrics and analysis will require your real inventory and sales data."
    }
  };

  const openFeaturePage = (feature) => {
    setFeatureModal(`feature-${feature}`);
    setError("");
    setMessage("");
  };

  useEffect(() => {
    if (!featureModal) return undefined;
    const handleEscape = (event) => {
      if (event.key === "Escape") setFeatureModal(null);
    };
    document.addEventListener("keydown", handleEscape);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", handleEscape);
      document.body.style.overflow = previousOverflow;
    };
  }, [featureModal]);

  const returnToWelcome = () => {
    setError("");
    setMessage("");
    setScreen("welcome");
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const renderThemeSwitch = (placement = "floating") => (
    <button
      type="button"
      className={`theme-switch theme-switch--${placement} ${theme === "dark" ? "is-dark" : ""}`}
      onClick={() => setTheme(theme === "light" ? "dark" : "light")}
      aria-label={`Switch to ${theme === "light" ? "dark" : "light"} mode`}
      title={`Switch to ${theme === "light" ? "dark" : "light"} mode`}
    >
      <span className="theme-icon sun-icon">☀</span>
      <span className="theme-track"><span className="theme-thumb">{theme === "light" ? "☀" : "☾"}</span></span>
      <span className="theme-icon moon-icon">☾</span>
    </button>
  );

  if (screen === "welcome") {
    return (
      <div className={`welcome-page ${theme}`}>
        {renderThemeSwitch("floating")}

        <div className="welcome-desktop">
          <header className="welcome-nav">
            <button className="welcome-brand" onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}>
              <span className="welcome-brand-icon">📦</span><span>SmartStock</span>
            </button>
            <nav className="welcome-nav-links">
              <button onClick={() => scrollToSection("welcome-features")}>Features</button>
              <button onClick={() => scrollToSection("welcome-about")}>About</button>
            </nav>
            <div className="welcome-nav-actions">
              <label className="workspace-language-picker welcome-language-picker" aria-label="Website language"><span>🌐</span><select value={language} onChange={(event) => setLanguage(event.target.value)} aria-label="Choose language"><option value="en">English</option><option value="hi">हिन्दी</option><option value="es">Español</option><option value="fr">Français</option><option value="de">Deutsch</option><option value="mr">मराठी</option><option value="bn">বাংলা</option><option value="ta">தமிழ்</option><option value="te">తెలుగు</option><option value="gu">ગુજરાતી</option><option value="kn">ಕನ್ನಡ</option><option value="ml">മലയാളം</option><option value="pa">ਪੰਜਾਬੀ</option><option value="ur">اردو</option></select></label>
              <button className="nav-login" onClick={openLogin}>Log In</button>
              <button className="nav-signup" onClick={openSignup}>Get Started</button>
            </div>
          </header>

          <main>
            <section className="welcome-hero">
              <div className="hero-copy">
                <div className="hero-badge"><span className="hero-badge-pulse" /> SMART INVENTORY · SMARTER DECISIONS</div>
                <h1>Know your stock.<br /><span>Own your next move.</span></h1>
                <p>Bring your inventory into focus. Organize products, spot potential shortages, and use demand insights to make more confident decisions—all in one workspace.</p>
                <div className="hero-actions">
                  <button className="hero-primary" onClick={openSignup}>Get Started <span>→</span></button>
                  <button className="hero-secondary" onClick={openLogin}>Log In</button>
                </div>
                <div className="hero-trust"><span>✓ One clear view</span><span>✓ Plan ahead</span><span>✓ Act sooner</span></div>
              </div>
              <div className="hero-visual" aria-hidden="true">
                <div className="dashboard-preview">
                  <div className="preview-topbar"><div className="preview-dots"><i></i><i></i><i></i></div><span>SmartStock Dashboard</span><span className="preview-live-indicator"><i></i> LIVE PREVIEW</span></div>
                  <div className="preview-content">
                    <div className="preview-welcome">Good morning 👋</div>
                    <div className="preview-stats">
                      <div><span>Products</span><strong>248</strong><small>+12 this month</small></div>
                      <div><span>In Stock</span><strong>92%</strong><small>Healthy level</small></div>
                      <div><span>Low Stock</span><strong>18</strong><small>Needs attention</small></div>
                    </div>
                    <div className="preview-chart"><div className="chart-heading"><span>Demand Overview <small> · sample data</small></span><b>Next 8 periods</b></div><div className="chart-bars" role="img" aria-label="Illustrative demand chart for eight periods"><i title="Period 1: 35%" style={{height:"35%"}}></i><i title="Period 2: 52%" style={{height:"52%"}}></i><i title="Period 3: 42%" style={{height:"42%"}}></i><i title="Period 4: 68%" style={{height:"68%"}}></i><i title="Period 5: 57%" style={{height:"57%"}}></i><i title="Period 6: 82%" style={{height:"82%"}}></i><i title="Period 7: 72%" style={{height:"72%"}}></i><i title="Period 8: 91%" style={{height:"91%"}}></i></div><div className="chart-period-labels"><span>1</span><span>2</span><span>3</span><span>4</span><span>5</span><span>6</span><span>7</span><span>8</span></div></div>
                  </div>
                </div>
                <div className="floating-card floating-alert">⚠️ <span><b>Low Stock Alert</b><small>3 products need attention</small></span></div>
                <div className="floating-card floating-forecast">📈 <span><b>Forecast Ready</b><small>Next 30 days analyzed</small></span></div>
              </div>
            </section>

            <section className="welcome-value-strip" aria-label="SmartStock benefits">
              <div className="value-strip-heading"><span>THE SMARTSTOCK ADVANTAGE</span><p>Less searching. Clearer signals. Better next steps.</p></div>
              <div className="value-strip-items">
                <div className="value-strip-item"><span className="value-strip-icon">◈</span><span><strong>One clear view</strong><small>Keep products and stock information organized.</small></span></div>
                <div className="value-strip-item"><span className="value-strip-icon">↗</span><span><strong>Plan ahead</strong><small>Use demand trends to prepare for what comes next.</small></span></div>
                <div className="value-strip-item"><span className="value-strip-icon">✓</span><span><strong>Act sooner</strong><small>Spot potential stock issues before they become urgent.</small></span></div>
              </div>
            </section>

            <section id="welcome-features" className="welcome-section" aria-label="SmartStock features">
              <div className="section-heading"><span>POWERFUL FEATURES</span><h2>Everything you need to stay in control.</h2><p>One simple platform to understand your inventory and make better decisions.</p></div>
              <div className="feature-grid">
                <button type="button" className="feature-card" onClick={() => openFeaturePage("inventory")}><span className="feature-icon">📦</span><span className="feature-kicker">01 / ORGANIZE</span><h3>Smart Inventory</h3><p>Keep products, stock levels, and inventory information organized in one clear view.</p><span className="feature-more">Explore inventory <b>↗</b></span></button>
                <button type="button" className="feature-card" onClick={() => openFeaturePage("forecasting")}><span className="feature-icon">📈</span><span className="feature-kicker">02 / ANTICIPATE</span><h3>Demand Forecasting</h3><p>Use historical sales patterns to prepare for future demand and plan stock more effectively.</p><span className="feature-more">Explore forecasting <b>↗</b></span></button>
                <button type="button" className="feature-card" onClick={() => openFeaturePage("alerts")}><span className="feature-icon">🚨</span><span className="feature-kicker">03 / RESPOND</span><h3>Stock Alerts</h3><p>Bring low-stock products into focus so you can prioritize what needs attention.</p><span className="feature-more">Explore alerts <b>↗</b></span></button>
                <button type="button" className="feature-card" onClick={() => openFeaturePage("insights")}><span className="feature-icon">📊</span><span className="feature-kicker">04 / UNDERSTAND</span><h3>Data Insights</h3><p>Turn inventory information into useful context for your next business decision.</p><span className="feature-more">Explore insights <b>↗</b></span></button>
              </div>
            </section>

            <section id="welcome-about" className="welcome-section about-section">
              <div className="about-card">
                <div className="about-visual"><span>📊</span><div></div><div></div><div></div></div>
                <div className="about-copy"><span>WHY SMARTSTOCK?</span><h2>Less guesswork. More control.</h2><p>Managing inventory manually can lead to overstocking, stockouts, and unnecessary losses. SmartStock combines inventory management with demand forecasting to help businesses turn their data into smarter actions.</p><button className="text-cta" onClick={openSignup}>Start using SmartStock <span>→</span></button></div>
              </div>
            </section>

            <section className="welcome-cta" aria-label="Get started with SmartStock"><div><span>READY TO GET STARTED?</span><h2>Make your inventory smarter.</h2><p>Create your SmartStock account and take control of your inventory.</p></div><button onClick={openSignup}>Create Your Account <span>→</span></button></section>
          </main>
          <footer className="welcome-footer"><span>© 2026 SmartStock</span><span>Inventory Intelligence System</span></footer>
        </div>

        <div className="welcome-mobile">
          <header className="mobile-welcome-nav"><button className="welcome-brand" onClick={() => window.scrollTo({top:0,behavior:"smooth"})} aria-label="SmartStock home"><span className="welcome-brand-icon">📦</span><span>SmartStock</span></button><nav className="mobile-nav-actions" aria-label="Main navigation"><label className="workspace-language-picker welcome-language-picker" aria-label="Website language"><span>🌐</span><select value={language} onChange={(event) => setLanguage(event.target.value)} aria-label="Choose language"><option value="en">EN</option><option value="hi">हिन्दी</option><option value="es">ES</option><option value="fr">FR</option><option value="de">DE</option><option value="mr">मराठी</option><option value="bn">বাংলা</option><option value="ta">தமிழ்</option><option value="te">తెలుగు</option><option value="gu">ગુજરાતી</option><option value="kn">ಕನ್ನಡ</option><option value="ml">മലയാളം</option><option value="pa">ਪੰਜਾਬੀ</option><option value="ur">اردو</option></select></label><button className="mobile-features-link" onClick={() => scrollToSection("mobile-features")}>Features</button><button className="mobile-login-link" onClick={openLogin}>Log In</button></nav></header>
          <main>
            <section className="mobile-hero"><div className="mobile-hero-glow" aria-hidden="true"><div className="mobile-hero-orbit orbit-one"></div><div className="mobile-hero-orbit orbit-two"></div><div className="mobile-hero-box">📦</div><span className="mobile-hero-spark spark-one">✦</span><span className="mobile-hero-spark spark-two">✧</span></div><div className="hero-badge">SMART INVENTORY · SMARTER DECISIONS</div><h1>Know your stock.<br /><span>Own your next move.</span></h1><p>Organize inventory, spot potential shortages, and use demand insights to make more confident decisions—all in one workspace.</p><button className="mobile-primary" onClick={openSignup}>Get Started <span>→</span></button><button className="mobile-secondary" onClick={openLogin}>Log In</button><div className="mobile-hero-trust"><span>✓ Easy to use</span><span>✓ Data-driven</span><span>✓ Secure</span></div>
            </section>
            <section className="mobile-value-strip" aria-label="SmartStock benefits"><div><b>◈</b><span><strong>Stay organized</strong><small>Stock in one place</small></span></div><div><b>↗</b><span><strong>Plan ahead</strong><small>See demand trends</small></span></div><div><b>✓</b><span><strong>Act sooner</strong><small>Notice stock issues</small></span></div></section>
            <section id="mobile-features" className="mobile-section" aria-label="SmartStock features"><span className="mobile-section-label">POWERFUL FEATURES</span><h2>Built to make inventory easier.</h2><div className="mobile-feature-list"><button type="button" className="mobile-feature-card" onClick={() => openFeaturePage("inventory")}><span className="mobile-feature-icon">📦</span><span><h3>Smart Inventory</h3><p>Track products and stock levels in one place.</p><b>Explore inventory ↗</b></span></button><button type="button" className="mobile-feature-card" onClick={() => openFeaturePage("forecasting")}><span className="mobile-feature-icon">📈</span><span><h3>Demand Forecasting</h3><p>Understand possible demand using historical data.</p><b>Explore forecasting ↗</b></span></button><button type="button" className="mobile-feature-card" onClick={() => openFeaturePage("alerts")}><span className="mobile-feature-icon">🚨</span><span><h3>Stock Alerts</h3><p>Know which products may need your attention.</p><b>Explore alerts ↗</b></span></button><button type="button" className="mobile-feature-card" onClick={() => openFeaturePage("insights")}><span className="mobile-feature-icon">📊</span><span><h3>Data Insights</h3><p>Turn inventory data into useful context.</p><b>Explore insights ↗</b></span></button></div></section>
            <section className="mobile-section mobile-about"><span className="mobile-section-label">WHY SMARTSTOCK?</span><h2>Less guesswork. More control.</h2><p>SmartStock brings inventory management and demand forecasting together so you can make data-driven decisions with confidence.</p><button className="mobile-text-cta" onClick={openSignup}>Create your account <span>→</span></button></section>
            <section className="mobile-cta" aria-label="Get started with SmartStock"><span>READY TO GET STARTED?</span><h2>Make your inventory smarter.</h2><button onClick={openSignup}>Get Started <span>→</span></button></section>
          </main>
          <footer className="mobile-footer">SmartStock © 2026</footer>
        </div>

        {featureModal && featurePages[featureModal] && (
          <div className="feature-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setFeatureModal(null); }}>
            <section className="feature-modal" role="dialog" aria-modal="true" aria-labelledby="feature-modal-title">
              <button type="button" className="feature-modal-close" onClick={() => setFeatureModal(null)} aria-label="Close feature details">×</button>
              <div className="feature-modal-header">
                <div className="feature-modal-icon" aria-hidden="true">{featurePages[featureModal].icon}</div>
                <div><span className="feature-modal-eyebrow">FEATURE {featurePages[featureModal].number} · {featurePages[featureModal].eyebrow}</span><h2 id="feature-modal-title">{featurePages[featureModal].title}</h2><p>{featurePages[featureModal].intro}</p></div>
              </div>
              <div className="feature-modal-body">
                <div className="feature-modal-benefits"><h3>What you can do</h3>{featurePages[featureModal].benefits.map((benefit, index) => <div className="feature-modal-benefit" key={benefit}><span>✓</span><div><strong>{benefit}</strong><p>{[
                  "Keep the information easy to find and understand.",
                  "Review what is changing and identify what needs attention.",
                  "Use the information to choose a practical next step."
                ][index]}</p></div></div>)}</div>
                <div className="feature-modal-workflow"><span className="feature-modal-eyebrow">HOW IT WORKS</span><div className="feature-modal-steps">{featurePages[featureModal].steps.map((step, index) => <div className="feature-modal-step" key={step}><span>0{index + 1}</span><strong>{step}</strong>{index < featurePages[featureModal].steps.length - 1 && <b aria-hidden="true">→</b>}</div>)}</div><p className="feature-modal-note">ⓘ {featurePages[featureModal].note}</p></div>
              </div>
              <div className="feature-modal-footer"><span>Want to try SmartStock?</span><div><button type="button" className="feature-modal-secondary" onClick={() => setFeatureModal(null)}>Keep exploring</button><button type="button" className="feature-modal-primary" onClick={() => { setFeatureModal(null); openSignup(); }}>Get Started <span>→</span></button></div></div>
            </section>
          </div>
        )}
      </div>
    );
  }

  // FEATURE DETAILS: individual explanations/pages opened from the landing page.
  // FEATURE DETAIL PAGES
  const activeFeature = featurePages[screen];
  if (activeFeature) {
    return (
      <div className={`feature-detail-page ${theme}`}>
        {renderThemeSwitch("floating")}
        <header className="feature-detail-nav">
          <button type="button" className="feature-detail-brand" onClick={returnToWelcome}><span>📦</span> SmartStock</button>
          <button type="button" className="feature-back-button" onClick={returnToWelcome}>← Back to home</button>
        </header>
        <main className="feature-detail-main">
          <section className="feature-detail-hero">
            <div className="feature-detail-copy">
              <span className="feature-detail-eyebrow">FEATURE {activeFeature.number} · {activeFeature.eyebrow}</span>
              <div className="feature-detail-icon" aria-hidden="true">{activeFeature.icon}</div>
              <h1>{activeFeature.title}</h1>
              <p>{activeFeature.intro}</p>
              <div className="feature-detail-actions">
                <button type="button" className="hero-primary" onClick={openSignup}>Get Started <span>→</span></button>
                <button type="button" className="hero-secondary" onClick={returnToWelcome}>Explore other features</button>
              </div>
            </div>
            <aside className="feature-detail-visual">
              <span className="feature-visual-label">HOW IT HELPS</span>
              {activeFeature.benefits.map((benefit, index) => (
                <div className="feature-benefit-row" key={benefit}><span>{String(index + 1).padStart(2, "0")}</span><p>{benefit}</p><b>✓</b></div>
              ))}
              <div className="feature-visual-glow" aria-hidden="true" />
            </aside>
          </section>
          <section className="feature-detail-content">
            <div className="feature-detail-section-heading"><span>GETTING STARTED</span><h2>A simple workflow, step by step.</h2><p>Here is how this part of SmartStock can fit into your day-to-day inventory process.</p></div>
            <div className="feature-step-grid">
              {activeFeature.steps.map((step, index) => <article className="feature-step-card" key={step}><span>STEP 0{index + 1}</span><h3>{step}</h3><p>{index === 0 ? "Start with accurate, up-to-date information." : index === 1 ? "Review the information and look for what needs attention." : "Use what you learned to choose the next practical action."}</p></article>)}
            </div>
            <div className="feature-detail-note"><span>ⓘ</span><p>{activeFeature.note}</p></div>
          </section>
          <section className="feature-detail-footer-cta"><div><span>READY TO EXPLORE SMARTSTOCK?</span><h2>Make your next stock decision with more clarity.</h2></div><button type="button" onClick={openSignup}>Create your account <span>→</span></button></section>
        </main>
        <footer className="feature-detail-footer"><span>© 2026 SmartStock</span><button type="button" onClick={returnToWelcome}>Back to home ↑</button></footer>
      </div>
    );
  }

  // DASHBOARD: signed-in workspace containing overview, inventory, forecasting and analytics.
  // DASHBOARD

  // ==================================================



  if (screen === "dashboard") {
    let lowStockItems = [];
    const totalUnits = inventoryItems.reduce((total, item) => total + (item.stockQuantityKnown === false || item.quantity == null ? 0 : Number(item.quantity || 0)), 0);
    const inventoryValue = inventoryItems.reduce((total, item) => total + (item.stockQuantityKnown === false || item.quantity == null ? 0 : (Number.isFinite(Number(item.quantity)) ? Number(item.quantity) : 0) * (Number.isFinite(Number(item.unitCost)) ? Number(item.unitCost) : 0)), 0);
    const selectedProduct = inventoryItems.find((item) => String(item.id) === String(selectedProductId));
    console.log("[SmartStock diagnostic] table render source", inventoryItems.map((item) => ({
      id: item.id, name: item.name, sku: item.sku, quantity: item.quantity
    })));
    const filteredItems = inventoryItems.filter((item) => {
      const search = inventorySearch.trim().toLowerCase();
      const searchable = `${item.name} ${item.sku} ${item.category} ${item.supplier || ""} ${item.location || ""}`.toLowerCase();
      const matchesSearch = !search || searchable.includes(search);
      const hasKnownStock = item.stockQuantityKnown !== false && item.quantity != null;
      const matchesFilter = inventoryFilter === "all" || (hasKnownStock && inventoryFilter === "low" && Number(item.quantity) <= Number(item.reorderAt)) || (hasKnownStock && inventoryFilter === "healthy" && Number(item.quantity) > Number(item.reorderAt)) || (hasKnownStock && inventoryFilter === "out" && Number(item.quantity) === 0);
      return matchesSearch && matchesFilter;
    }).sort((a, b) => {
      const key = inventorySort.key;
      const av = a[key] ?? "";
      const bv = b[key] ?? "";
      const comparison = typeof av === "number" || typeof bv === "number" ? Number(av || 0) - Number(bv || 0) : String(av).localeCompare(String(bv), undefined, { numeric: true, sensitivity: "base" });
      return inventorySort.direction === "asc" ? comparison : -comparison;
    });
    const totalInventoryPages = Math.max(1, Math.ceil(filteredItems.length / INVENTORY_PAGE_SIZE));
    const safeInventoryPage = Math.min(inventoryPage, totalInventoryPages);
    const pageInventoryItems = filteredItems.slice((safeInventoryPage - 1) * INVENTORY_PAGE_SIZE, safeInventoryPage * INVENTORY_PAGE_SIZE);
    const setSort = (key) => setInventorySort((current) => ({ key, direction: current.key === key && current.direction === "asc" ? "desc" : "asc" }));
    const openNewProduct = () => {
      // The product form only exists on the Products page, so navigate there first.
      setWorkspaceSection("products");
      setEditingProductId(null);
      setProductDraft({ name: "", sku: "", category: "General", quantity: "", reorderAt: "5", unitCost: "", supplier: "", location: "", description: "", imageUrl: "" });
      setShowProductForm(true);
      setInventoryNotice("");
    };
    const openEditProduct = (item) => {
      setEditingProductId(item.id);
      setProductDraft({ name: item.name || "", sku: item.sku || "", category: item.category || "General", quantity: item.stockQuantityKnown === false || item.quantity == null ? "" : String(item.quantity), reorderAt: String(item.reorderAt ?? 5), unitCost: String(item.unitCost ?? ""), supplier: item.supplier || "", location: item.location || "", description: item.description || "", imageUrl: item.imageUrl || "" });
      setShowProductForm(true);
      setSelectedProductId(null);
      setInventoryNotice("");
      // The edit form is rendered near the top of the workspace; bring it into view.
      window.scrollTo({ top: 0, behavior: "smooth" });
    };
    const toggleInventorySelection = (id) => setSelectedInventoryIds(current =>
      current.some(value => String(value) === String(id))
        ? current.filter(value => String(value) !== String(id))
        : [...current, id]
    );
    const togglePageSelection = (checked, pageItems) => {
      const pageIds = pageItems.map(item => item.id);
      setSelectedInventoryIds(current => checked
        ? [...new Set([...current, ...pageIds])]
        : current.filter(id => !pageIds.some(pageId => String(pageId) === String(id)))
      );
    };
    const bulkDeleteInventory = () => {
      if (!selectedInventoryIds.length) return;
      if (!window.confirm(`Delete ${selectedInventoryIds.length} selected product(s)? This cannot be undone.`)) return;
      const removed = inventoryItems.filter(item => selectedInventoryIds.some(id => String(id) === String(item.id)));
      setInventoryItems(items => items.filter(item => !selectedInventoryIds.some(id => String(id) === String(item.id))));
      setActivityLog(log => [{ id: Date.now(), message: `Bulk deleted ${removed.length} products`, detail: removed.map(item => item.name).join(", "), at: new Date().toISOString() }, ...log].slice(0, 50));
      setSelectedInventoryIds([]);
      setInventoryNotice(`${removed.length} product(s) deleted.`);
    };
    const bulkEditInventory = () => {
      if (!selectedInventoryIds.length) return;
      const category = window.prompt("Set a category for all selected products (leave blank to cancel):");
      if (category === null || !category.trim()) return;
      const updated = inventoryItems.map(item =>
        selectedInventoryIds.some(id => String(id) === String(item.id))
          ? { ...item, category: category.trim(), updatedAt: new Date().toISOString() }
          : item
      );
      setInventoryItems(updated);
      setActivityLog(log => [{ id: Date.now(), message: `Bulk updated ${selectedInventoryIds.length} products`, detail: `Category changed to ${category.trim()}`, at: new Date().toISOString() }, ...log].slice(0, 50));
      setInventoryNotice(`Updated category for ${selectedInventoryIds.length} product(s).`);
      setSelectedInventoryIds([]);
    };

    const refreshInventory = async () => {
      setIsRefreshing(true);
      setInventoryNotice("Refreshing inventory and forecasting data…");
      try {
        let refreshedInventory = inventoryItems;
        const savedInventory = localStorage.getItem("smartstock-inventory");
        if (savedInventory !== null) {
          const parsedInventory = JSON.parse(savedInventory);
          if (!Array.isArray(parsedInventory)) throw new Error("Saved inventory data is not a valid product list.");
          refreshedInventory = normalizeInventoryRecords(parsedInventory.filter(item => !isPreloadedSampleProduct(item)));
          setInventoryItems(refreshedInventory);
        }

        let refreshedSales = salesHistory;
        if (window.indexedDB) {
          const db = await new Promise((resolve, reject) => {
            const request = window.indexedDB.open("smartstock-data", 1);
            request.onupgradeneeded = () => {
              if (!request.result.objectStoreNames.contains("datasets")) request.result.createObjectStore("datasets");
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error || new Error("Could not open forecasting storage."));
          });
          refreshedSales = await new Promise((resolve, reject) => {
            const tx = db.transaction("datasets", "readonly");
            const request = tx.objectStore("datasets").get("sales-history");
            request.onsuccess = () => resolve(expandSalesHistory(request.result));
            request.onerror = () => reject(request.error || new Error("Could not read saved sales history."));
            tx.oncomplete = () => db.close();
            tx.onerror = () => { db.close(); reject(tx.error || new Error("Could not read saved sales history.")); };
          });
        } else {
          refreshedSales = expandSalesHistory(JSON.parse(localStorage.getItem("smartstock-sales-history") || "null"));
        }
        setSalesHistory(refreshedSales);
        setSalesHistoryReady(true);
        setActiveSalesPoint(null);
        setSalesImportNotice(refreshedSales.length
          ? `Forecasting refreshed: ${refreshedSales.length.toLocaleString()} sales records loaded.`
          : "No saved sales history was found. Import your sales-history CSV to generate the graph and forecasts.");
        setInventoryNotice(`Refresh complete: ${refreshedInventory.length.toLocaleString()} inventory products and ${refreshedSales.length.toLocaleString()} sales records loaded. Forecasts and graphs recalculated.`);
      } catch (storageError) {
        console.error("Could not refresh SmartStock data:", storageError);
        setInventoryNotice(`Refresh failed: ${storageError.message || "Saved browser data could not be read."}`);
      } finally {
        setIsRefreshing(false);
      }
    };

    const addInventoryItem = (event) => {
      event.preventDefault();
      const name = productDraft.name.trim();
      const sku = productDraft.sku.trim();
      const quantity = Number(productDraft.quantity);
      const reorderAt = Number(productDraft.reorderAt);
      const unitCost = productDraft.unitCost === "" ? 0 : Number(productDraft.unitCost);
      if (!name || !sku || productDraft.quantity === "" || !Number.isFinite(quantity) || quantity < 0 || !Number.isInteger(quantity) || !Number.isFinite(reorderAt) || reorderAt < 0 || !Number.isInteger(reorderAt) || !Number.isFinite(unitCost) || unitCost < 0) {
        setInventoryNotice("Enter a product name, unique SKU, whole-number quantities, and a valid non-negative unit cost.");
        return;
      }
      if (productDraft.imageUrl.trim() && !/^https?:\/\//i.test(productDraft.imageUrl.trim())) {
        setInventoryNotice("Product image must use a valid http or https URL.");
        return;
      }
      if (inventoryItems.some((item) => String(item.sku || "").trim().toLowerCase() === sku.trim().toLowerCase() && String(item.id) !== String(editingProductId))) {
        setInventoryNotice("That SKU already exists. Use a unique SKU.");
        return;
      }
      const product = { id: editingProductId ?? Date.now(), name, sku, category: productDraft.category.trim() || "General", quantity, reorderAt, unitCost, supplier: productDraft.supplier.trim(), location: productDraft.location.trim(), description: productDraft.description.trim(), imageUrl: productDraft.imageUrl.trim(), updatedAt: new Date().toISOString() };
      if (editingProductId !== null) {
        const previousSku = String(productDraft.sku || "").trim().toLowerCase();
        const nextSku = sku.trim().toLowerCase();

        // Resolve the record from the current rendered inventory before logging
        // success. The audit trail must never claim a save if no row was changed.
        let targetIndex = inventoryItems.findIndex(
          (item) =>
            String(item.id) === String(editingProductId) &&
            String(item.sku || "").trim().toLowerCase() === previousSku
        );

        // Legacy records can have a changed ID; SKU is the fallback business key.
        if (targetIndex < 0 && previousSku) {
          targetIndex = inventoryItems.findIndex(
            (item) => String(item.sku || "").trim().toLowerCase() === previousSku
          );
        }

        if (targetIndex < 0) {
          console.error("SmartStock could not find the product to update:", {
            editingProductId, previousSku, nextSku
          });
          setInventoryNotice("Update failed: this product is no longer in the inventory. Refresh and try again.");
          return;
        }

        const previous = inventoryItems[targetIndex];
        const previousQuantity = Number(previous.quantity ?? 0);
        const updatedProduct = {
          ...previous,
          ...product,
          id: previous.id,
          stockHistory: [
            ...(Array.isArray(previous.stockHistory) ? previous.stockHistory : []),
            ...(previousQuantity !== quantity ? [{
              id: Date.now(),
              type: quantity > previousQuantity ? "Stock increased" : "Stock decreased",
              delta: quantity - previousQuantity,
              from: previousQuantity,
              to: quantity,
              reason: "Quantity changed while editing product",
              at: new Date().toISOString()
            }] : [])
          ].slice(-100)
        };

        const nextItems = inventoryItems.map((item, index) =>
          index === targetIndex ? updatedProduct : item
        );

        console.log("[SmartStock diagnostic] edit prepared", {
          editingProductId,
          matchedIndex: targetIndex,
          matchedId: previous.id,
          matchedName: previous.name,
          oldQuantity: previousQuantity,
          newQuantity: updatedProduct.quantity,
          nextItemsTarget: nextItems[targetIndex]
        });

        // Persist the exact same updated array immediately, then update React state.
        // This keeps the inventory table, overview cards, analytics, and Refresh
        // button reading from one consistent source without needing a page reload.
        try {
          localStorage.setItem("smartstock-inventory", JSON.stringify(nextItems));
        } catch (storageError) {
          console.error("Could not persist the updated SmartStock inventory:", storageError);
          setInventoryNotice("Update could not be saved in this browser. Check available storage and try again.");
          return;
        }
        setInventoryItems(nextItems);
        setActivityLog(log => [{
          id: Date.now(),
          message: `Product updated: ${name}`,
          detail: `SKU ${sku} · stock ${previousQuantity} → ${quantity} · changes saved`,
          at: new Date().toISOString()
        }, ...log].slice(0, 50));
        setInventoryNotice(`${name} updated successfully.`);
      } else {
        product.stockHistory = [{ id: Date.now(), type: "Opening stock", delta: quantity, from: 0, to: quantity, reason: "Product created", at: new Date().toISOString() }];
        setInventoryItems((items) => [...items, product]);
        setActivityLog(log => [{ id: Date.now(), message: `Product added: ${name}`, detail: `SKU ${sku} · ${quantity} units · ${product.category}`, at: new Date().toISOString() }, ...log].slice(0, 50));
        setInventoryNotice(`${name} added to this workspace.`);
      }
      setProductDraft({ name: "", sku: "", category: "General", quantity: "", reorderAt: "5", unitCost: "", supplier: "", location: "", description: "", imageUrl: "" });
      setEditingProductId(null);
      setShowProductForm(false);
    };
    const adjustStock = (item) => {
      const raw = window.prompt(`Adjust stock for ${item.name}. Enter a positive number to add stock or a negative number to remove stock.`, "1");
      if (raw === null) return;
      const delta = Number(raw);
      if (!Number.isInteger(delta) || delta === 0) { setInventoryNotice("Enter a non-zero whole number for the stock adjustment."); return; }
      const nextQuantity = Number(item.quantity || 0) + delta;
      if (nextQuantity < 0) { setInventoryNotice("Stock cannot be reduced below zero."); return; }
      const reason = window.prompt("Reason for this stock movement (optional):", delta > 0 ? "Stock received" : "Stock issued");
      if (reason === null) return;
      const nextItems = inventoryItems.map(product =>
        String(product.id) === String(item.id)
          ? { ...product, quantity: nextQuantity, updatedAt: new Date().toISOString(), stockHistory: [...(Array.isArray(product.stockHistory) ? product.stockHistory : []), { id: Date.now(), type: delta > 0 ? "Stock received" : "Stock issued", delta, from: Number(item.quantity || 0), to: nextQuantity, reason, at: new Date().toISOString() }].slice(-100) }
          : product
      );
      try {
        localStorage.setItem("smartstock-inventory", JSON.stringify(normalizeInventoryRecords(nextItems)));
      } catch (storageError) {
        console.error("Could not save stock adjustment:", storageError);
        setInventoryNotice("Stock adjustment could not be saved in this browser.");
        return;
      }
      setInventoryItems(nextItems);
      setActivityLog(log => [{ id: Date.now(), message: `${delta > 0 ? "Stock added" : "Stock removed"}: ${item.name}`, detail: `${delta > 0 ? "+" : ""}${delta} units · ${reason.trim() || "No reason provided"}`, at: new Date().toISOString() }, ...log].slice(0, 12));
      setInventoryNotice(`Stock updated for ${item.name}: ${nextQuantity} units now on hand.`);
    };
    const removeProduct = (item) => {
      if (!window.confirm(`Remove ${item.name} (${item.sku}) from this workspace?`)) return;
      setInventoryItems((items) => items.filter((product) => String(product.id) !== String(item.id)));
      setActivityLog(log => [{ id: Date.now(), message: `Product removed: ${item.name}`, detail: `SKU ${item.sku} · ${item.quantity} units were on hand`, at: new Date().toISOString() }, ...log].slice(0, 50));
      setSelectedProductId(null);
      setInventoryNotice(`${item.name} removed from this workspace.`);
    };
    const money = (value) => new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 }).format(Number(value || 0));
    const csvEscape = (value) => `"${String(value ?? "").replace(/"/g, '""')}"`;
    const exportInventoryCsv = () => {
      const columns = ["name", "sku", "category", "quantity", "reorderAt", "unitCost", "supplier", "location", "description"];
      const csv = [columns.join(","), ...inventoryItems.map((item) => columns.map((key) => csvEscape(item[key])).join(","))].join("\r\n");
      const blob = new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `smartstock-inventory-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setActivityLog(log => [{ id: Date.now(), message: "Inventory exported to CSV", detail: `${inventoryItems.length} product records exported`, at: new Date().toISOString() }, ...log].slice(0, 50));
      setInventoryNotice(`Exported ${inventoryItems.length} product records to CSV.`);
    };
    const parseCsv = (text, mode = "inventory") => {
      const rows = []; let row = []; let cell = ""; let quoted = false;
      for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        if (ch === '"' && quoted && text[i + 1] === '"') { cell += '"'; i += 1; }
        else if (ch === '"') quoted = !quoted;
        else if (ch === "," && !quoted) { row.push(cell); cell = ""; }
        else if ((ch === "\n" || ch === "\r") && !quoted) { if (ch === "\r" && text[i + 1] === "\n") i += 1; row.push(cell); if (row.some(v => v.trim())) rows.push(row); row = []; cell = ""; }
        else cell += ch;
      }
      row.push(cell); if (row.some(v => v.trim())) rows.push(row);
      if (rows.length < 2) throw new Error("The CSV needs a header row and at least one data row.");
      const norm = (v) => String(v || "").replace(/^\uFEFF/, "").toLowerCase().trim().replace(/[^a-z0-9]/g, "");
      const headers = rows.shift().map(norm);
      const sourceRecords = rows;
      const aliases = {
        name: ["name","product","productname","item","itemname","title"],
        sku: ["sku","productid","itemid","productcode","itemcode","barcode","id"],
        category: ["category","productcategory","type"],
        quantity: ["quantity","onhand","stock","currentstock","stockquantity","availablequantity"],
        reorderAt: ["reorderat","reorderthreshold","reorderlevel","minimumstock","minstock","reorderpoint"],
        unitCost: ["unitcost","unitprice","unitpriceinr","price","cost","purchaseprice"],
        supplier: ["supplier","vendor","suppliername","vendorname"],
        location: ["location","store","storeid","warehouse","storename"],
        description: ["description","notes","details","productdescription"]
      };
      const idx = (field) => headers.findIndex(h => aliases[field].includes(h));
      const col = Object.fromEntries(Object.keys(aliases).map(k => [k, idx(k)]));
      if (mode === "sales") {
        const requiredSalesHeaders = [
          headers.some(h => ["itemid", "productid", "sku"].includes(h)),
          headers.some(h => ["storeid", "store", "location"].includes(h)),
          headers.some(h => ["date", "salesdate", "ds"].includes(h)),
          headers.some(h => ["salesquantity", "unitsales", "quantitysold", "demand"].includes(h))
        ];
        if (requiredSalesHeaders.some(found => !found)) {
          throw new Error("Sales CSV needs item_id, store_id, date, and sales_quantity columns.");
        }
        return { headers, records: sourceRecords };
      }
      if (col.name < 0) throw new Error("Couldn't identify a product-name column. Include a header such as product_name, name, item, or product.");
      const hasStock = col.quantity >= 0;
      if (!hasStock) throw new Error("Couldn't identify a stock column. Include a header such as current_stock, quantity, stock, or on_hand.");
      const hasSalesHistory = headers.includes("salesquantity") && headers.includes("date");
      const read = (record, field, fallback="") => col[field] < 0 ? fallback : String(record[col[field]] ?? fallback).trim();
      const dateIndex = headers.indexOf("date");
      const salesIndex = headers.indexOf("salesquantity");
      const productIdIndex = headers.findIndex(h => ["productid","itemid","sku","productcode","itemcode","barcode"].includes(h));
      const storeIndex = headers.findIndex(h => ["storeid","store","storename","location","warehouse"].includes(h));
      const latestByKey = new Map(); let collapsedRows = 0;
      rows.forEach((record, index) => {
        const name = read(record,"name");
        if (!name) return;
        const rawId = productIdIndex >= 0 ? String(record[productIdIndex] || "").trim() : "";
        const rawStore = storeIndex >= 0 ? String(record[storeIndex] || "").trim() : "";
        const sku = read(record,"sku",rawId || `IMPORT-${index+1}`) || `IMPORT-${index+1}`;
        const quantityRaw = read(record,"quantity","0").replace(/[,\s₹$]/g,"");
        const reorderRaw = read(record,"reorderAt","5").replace(/[,\s₹$]/g,"");
        const costRaw = read(record,"unitCost","0").replace(/[,\s₹$]/g,"");
        const quantity = Number(quantityRaw); const reorderAt = Number(reorderRaw); const unitCost = Number(costRaw);
        if (quantityRaw === "" || !Number.isInteger(quantity) || quantity < 0 || !Number.isInteger(reorderAt) || reorderAt < 0 || !Number.isFinite(unitCost) || unitCost < 0) throw new Error(`Row ${index+2}: stock, reorder level, or unit price has an invalid value.`);
        const salesValue = salesIndex >= 0 ? Number(String(record[salesIndex] || 0).replace(/,/g,"")) : 0;
        const item = { id: `csv-${Date.now()}-${index}`, name, sku, category: read(record,"category","General") || "General", quantity, reorderAt, unitCost, supplier: read(record,"supplier"), location: rawStore || read(record,"location"), description: read(record,"description"), updatedAt: new Date().toISOString(), _sourceRows: 1, _salesTotal: Number.isFinite(salesValue) ? salesValue : 0, _salesRecords: hasSalesHistory ? [{ productId: rawId || sku, productName: name, storeId: rawStore || read(record,"location"), date: String(record[dateIndex] || "").trim(), salesQuantity: Number.isFinite(salesValue) ? salesValue : 0 }] : [] };
        // Repeated dated rows represent one product per store; keep the latest stock snapshot.
        const key = `${sku.toLowerCase()}::${(rawStore || item.location).toLowerCase()}`;
        if (latestByKey.has(key)) {
          collapsedRows += 1;
          const previous = latestByKey.get(key);
          const previousDate = dateIndex >= 0 ? String(previous._sourceDate || "") : "";
          const currentDate = dateIndex >= 0 ? String(record[dateIndex] || "") : "";
          item._sourceRows = (previous._sourceRows || 1) + 1;
          item._salesTotal = (previous._salesTotal || 0) + item._salesTotal;
          item._salesRecords = [...(previous._salesRecords || []), ...(item._salesRecords || [])];
          if (currentDate < previousDate) { previous._sourceRows = item._sourceRows; previous._salesTotal = item._salesTotal; previous._salesRecords = item._salesRecords; }
          else { item._sourceDate = currentDate; latestByKey.set(key,item); }
        } else { item._sourceDate = dateIndex >= 0 ? String(record[dateIndex] || "") : ""; latestByKey.set(key,item); }
      });
      const imported = Array.from(latestByKey.values()).map(item => { const clean = {...item}; delete clean._sourceDate; return clean; });
      const salesRecords = imported.flatMap(item => item._salesRecords || []);
      if (!imported.length) throw new Error("No usable product rows were found in this CSV.");
      // Repeated product/store rows are collapsed above. Existing inventory conflicts are shown in review, not silently rejected.
      const existing = new Map(inventoryItems.map(item => [`${String(item.sku).toLowerCase()}::${String(item.location||"").toLowerCase()}`, item]));
      const reviewRows = imported.map(item => {
        const match = existing.get(`${item.sku.toLowerCase()}::${String(item.location||"").toLowerCase()}`);
        return {...item, _action: match ? "update" : "add", _matchedId: match ? match.id : null, _changeNote: match ? `Matches existing SKU ${match.sku}; will update that record` : "New product record"};
      });
      return { rows: reviewRows, sourceRows: rows.length, collapsedRows, hasSalesHistory, salesRecords, hasStore: storeIndex >= 0, headers, records: sourceRecords };
    };
    const importInventoryCsv = (event) => {
      const file = event.target.files?.[0]; if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const csvText = String(reader.result || "");
        // One upload entry point: detect Walmart sales CSVs and route them
        // automatically; all other supported CSVs enter inventory review.
        try {
          parseCsv(csvText, "sales");
          importSalesHistoryCsv(file, csvText);
          setInventoryNotice("");
        } catch (notSalesCsv) {
          try {
            const parsed = parseCsv(csvText);
            setCsvReview(parsed); setCsvReviewFile(file.name);
            setInventoryNotice("");
          } catch (err) {
            setInventoryNotice(err.message || "Unable to read this CSV. Check the file format.");
          }
        }
        event.target.value = "";
      };
      reader.onerror = () => { setInventoryNotice("Could not read that file. Please try another CSV."); event.target.value = ""; };
      reader.readAsText(file);
    };
    const removeImportedSalesData = async () => {
      const isImported = item => Boolean(item.csvImported) || /^(sales-|csv-|import-)/.test(String(item.id || ""));
      const importedProductCount = inventoryItems.filter(isImported).length;
      const salesCount = salesHistory.length;
      if (!salesCount && !importedProductCount) {
        setSalesImportNotice("There is no imported sales or CSV inventory data to remove.");
        setInventoryNotice("There is no imported CSV data to remove.");
        return;
      }
      const confirmed = window.confirm(`Remove ${salesCount.toLocaleString()} imported sales records and ${importedProductCount} CSV-imported inventory products? Manually added products will be kept.`);
      if (!confirmed) return;

      setIsRefreshing(true);
      setInventoryNotice("Removing imported CSV data…");
      try {
        // Wait for the IndexedDB delete transaction to finish before changing
        // React state. The persistence effect can then write an empty dataset,
        // never race the delete and restore the previous CSV.
        if (window.indexedDB) {
          const db = await new Promise((resolve, reject) => {
            const request = window.indexedDB.open("smartstock-data", 1);
            request.onupgradeneeded = () => {
              if (!request.result.objectStoreNames.contains("datasets")) request.result.createObjectStore("datasets");
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error || new Error("Could not open forecasting storage."));
          });
          await new Promise((resolve, reject) => {
            const tx = db.transaction("datasets", "readwrite");
            tx.objectStore("datasets").delete("sales-history");
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error || new Error("Could not delete saved sales history."));
            tx.onabort = () => reject(tx.error || new Error("Sales history deletion was cancelled."));
          }).finally(() => db.close());
        }
        try { localStorage.removeItem("smartstock-sales-history"); } catch (_) {}

        setSalesHistory([]);
        setSalesHistoryReady(true);
        setActiveSalesPoint(null);
        setSalesImportFile("");
        setSalesImportNotice(`Removed ${salesCount.toLocaleString()} sales records and ${importedProductCount} imported inventory products.`);
        setInventoryItems(current => current.flatMap(item => {
          if (!isImported(item)) return [item];
          // If a CSV updated a pre-existing manual product, restore its original
          // record instead of deleting the user's manually-created item.
          if (item._csvImportSnapshot) return [item._csvImportSnapshot];
          return [];
        }));
        setSelectedProductId(current => {
          const selected = inventoryItems.find(item => String(item.id) === String(current));
          return selected && isImported(selected) && !selected._csvImportSnapshot ? null : current;
        });
        setActivityLog(log => [{ id: Date.now(), message: "Imported data removed", detail: `${salesCount.toLocaleString()} sales records · ${importedProductCount} imported inventory products removed or restored`, at: new Date().toISOString() }, ...log].slice(0, 50));
        setInventoryNotice(`Imported data removed: ${salesCount.toLocaleString()} sales records cleared and ${importedProductCount} imported inventory records removed/restored. Manually added products were kept.`);
      } catch (error) {
        console.error("Could not remove imported SmartStock data:", error);
        setInventoryNotice(`Could not completely remove imported data: ${error.message || "Storage deletion failed."}`);
      } finally {
        setIsRefreshing(false);
      }
    };

    const importSalesHistoryCsv = (file, csvText = null) => {
      if (!file) return;
      if (!salesHistoryReady) {
        setSalesImportNotice("Saved forecasting data is still loading. Please wait a moment and import the CSV again.");
        return;
      }
      setSalesImportNotice("");
      const processSalesCsv = (text) => {
        try {
          const parsed = parseCsv(String(text || ""), "sales");
          const headers = parsed.headers;
          const records = parsed.records;
          const findColumn = (...names) => headers.findIndex(header => names.includes(header));
          const itemIndex = findColumn("itemid", "productid", "sku");
          const storeIndex = findColumn("storeid", "store", "location");
          const dateIndex = findColumn("date", "salesdate", "ds", "salesdatekey");
          const quantityIndex = findColumn("salesquantity", "unitsales", "quantitysold", "demand", "salesqty", "units");
          if ([itemIndex, storeIndex, dateIndex, quantityIndex].some(index => index < 0)) {
            throw new Error("Sales CSV needs item_id, store_id, date, and sales_quantity columns.");
          }
          const priceIndex = findColumn("sellprice", "sellingprice", "price");
          const featureValue = (row, ...names) => {
            const column = findColumn(...names);
            const value = column >= 0 ? Number(String(row[column] ?? "0").replace(/,/g, "")) : 0;
            return Number.isFinite(value) ? value : 0;
          };
          const splitIndex = findColumn("datasetsplit", "split");
          const unique = new Map();
          let skipped = 0;
          records.forEach((row, index) => {
            const productId = String(row[itemIndex] || "").trim();
            const storeId = String(row[storeIndex] || "").trim();
            const date = String(row[dateIndex] || "").trim();
            const quantityText = String(row[quantityIndex] ?? "").replace(/,/g, "").trim();
            const salesQuantity = Number(quantityText);
            const sellPrice = priceIndex >= 0 ? Number(String(row[priceIndex] || "0").replace(/,/g, "")) : 0;
            if (!productId || !storeId || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(salesQuantity) || salesQuantity < 0) {
              skipped += 1;
              return;
            }
            const key = `${productId}::${storeId}::${date}`;
            unique.set(key, {
              productId, storeId, date, salesQuantity, sellPrice: Number.isFinite(sellPrice) ? sellPrice : 0,
              lag1: featureValue(row, "lag1"), lag7: featureValue(row, "lag7"), lag28: featureValue(row, "lag28"),
              rolling7: featureValue(row, "rollingmean7"), rolling28: featureValue(row, "rollingmean28"),
              wday: featureValue(row, "wday", "dayofweek"), month: featureValue(row, "month"),
              weekend: featureValue(row, "isweekend"),
              split: splitIndex >= 0 ? String(row[splitIndex] || "train").trim().toLowerCase() : "train"
            });
          });
          if (!unique.size) throw new Error("No valid sales rows were found. Check the required columns and values.");
          const imported = Array.from(unique.values()).sort((a,b) => a.date.localeCompare(b.date));
          // A new sales CSV replaces the previous forecasting dataset.
          // This prevents old dates/products from silently mixing with a new upload.
          setSalesHistory(imported);
          // Also list sales-dataset products in Product Inventory. Their on-hand
          // stock is unknown because the sales CSV contains units sold, not stock.
          const salesProductIds = Array.from(new Set(imported.map(record => record.productId)));
          const salesInventoryCandidates = [...inventoryItems];
          salesProductIds.forEach(productId => {
            const exists = salesInventoryCandidates.some(item =>
              String(item.sku || "").trim().toLowerCase() === productId.toLowerCase()
            );
            if (!exists) {
              salesInventoryCandidates.push({
                id: `sales-${productId}`,
                csvImported: true,
                name: productId,
                sku: productId,
                category: "Imported sales data",
                quantity: null,
                stockQuantityKnown: false,
                reorderAt: 0,
                unitCost: 0,
                supplier: "",
                location: "",
                description: "Imported from sales history. Enter actual on-hand stock to enable inventory calculations."
              });
            }
          });
          const inventoryMerge = mergeInventoryRecordsDetailed(salesInventoryCandidates);
          setInventoryItems(inventoryMerge.items);
          if (inventoryMerge.mergedCount) setInventoryMergeNotice(describeInventoryMerge(inventoryMerge));
          const itemCount = new Set(imported.map(record => record.productId)).size;
          const storeCount = new Set(imported.map(record => record.storeId)).size;
          setSalesImportFile(file.name);
          setSalesImportNotice(`Replaced forecasting history with ${imported.length.toLocaleString()} daily sales records for ${itemCount} products across ${storeCount} stores.${skipped ? ` Skipped ${skipped} invalid rows.` : ""}${inventoryMerge.mergedCount ? ` ${describeInventoryMerge(inventoryMerge)}` : " Inventory quantities were not changed."}`);
          setActivityLog(log => [{ id: Date.now(), message: "Sales history imported", detail: `${imported.length.toLocaleString()} daily records · ${itemCount} products · ${storeCount} stores`, at: new Date().toISOString() }, ...log].slice(0, 50));
        } catch (error) {
          setSalesImportNotice(error.message || "Could not read this sales CSV.");
        } finally {
          // The single upload input is reset by importInventoryCsv after routing.
        }
      };
      if (typeof csvText === "string") {
        processSalesCsv(csvText);
      } else {
        const reader = new FileReader();
        reader.onload = () => processSalesCsv(String(reader.result || ""));
        reader.onerror = () => setSalesImportNotice("Could not read this file. Please try another CSV.");
        reader.readAsText(file);
      }
    };

    const demandModel = trainDemandRegression(salesHistory);
    const salesForecastRows = (() => {
      if (!salesHistory.length || !demandModel.ready) return [];
      const latestDate = salesHistory.reduce((latest, record) => record.date > latest ? record.date : latest, "");
      const latestTime = new Date(`${latestDate}T00:00:00Z`).getTime();
      const cutoff = latestTime - 27 * 86400000;
      const groups = new Map();
      const series = new Map();
      salesHistory.forEach(record => {
        const key = `${record.productId}::${record.storeId}`;
        if (!series.has(key)) series.set(key, []);
        series.get(key).push(record);
        const time = new Date(`${record.date}T00:00:00Z`).getTime();
        if (time >= cutoff && time <= latestTime) {
          const group = groups.get(record.productId) || { productId: record.productId, units28: 0, stores: new Set() };
          group.units28 += Number(record.salesQuantity || 0);
          group.stores.add(record.storeId);
          groups.set(record.productId, group);
        }
      });
      const futureTotals = new Map();
      series.forEach(rows => {
        rows.sort((a, b) => a.date.localeCompare(b.date));
        const last = rows[rows.length - 1];
        const history = new Map(rows.map(row => [row.date, Number(row.salesQuantity || 0)]));
        const latest = new Date(`${last.date}T00:00:00Z`);
        const forecasts = [];
        for (let day = 1; day <= 28; day += 1) {
          const date = new Date(latest.getTime() + day * 86400000);
          const dateKey = date.toISOString().slice(0, 10);
          const prior = offset => new Date(date.getTime() - offset * 86400000).toISOString().slice(0, 10);
          const avg = count => Array.from({ length: count }, (_, i) => history.get(prior(i + 1)) || 0).reduce((sum, value) => sum + value, 0) / count;
          const weekday = ((date.getUTCDay() + 1) % 7) + 1;
          const rawPrediction = demandModel.predict({
            lag1: history.get(prior(1)) || 0, lag7: history.get(prior(7)) || 0, lag28: history.get(prior(28)) || 0,
            rolling7: avg(7), rolling28: avg(28), sellPrice: Number(last.sellPrice || 0),
            wday: weekday, month: date.getUTCMonth() + 1, weekend: date.getUTCDay() === 0 || date.getUTCDay() === 6 ? 1 : 0
          });
          // Guard against exponential blow-ups when a regression prediction is
          // outside the range represented by this item's observed sales.
          const recentObserved = rows
            .filter(row => row.date <= last.date)
            .slice(-28)
            .map(row => Math.max(0, Number(row.salesQuantity) || 0));
          const recentMean = recentObserved.length
            ? recentObserved.reduce((sum, value) => sum + value, 0) / recentObserved.length
            : 0;
          const observedPeak = recentObserved.length ? Math.max(...recentObserved) : recentMean;
          const reasonableCeiling = Math.max(1, observedPeak * 2, recentMean * 3);
          const prediction = Math.min(Math.max(0, rawPrediction), reasonableCeiling);
          history.set(dateKey, prediction);
          forecasts.push(prediction);
        }
        const productId = last.productId;
        const total = futureTotals.get(productId) || { forecast7: 0, forecast14: 0, forecast28: 0 };
        total.forecast7 += forecasts.slice(0, 7).reduce((sum, value) => sum + value, 0);
        total.forecast14 += forecasts.slice(0, 14).reduce((sum, value) => sum + value, 0);
        total.forecast28 += forecasts.reduce((sum, value) => sum + value, 0);
        futureTotals.set(productId, total);
      });
      return Array.from(groups.values()).map(group => {
        const future = futureTotals.get(group.productId) || { forecast7: 0, forecast14: 0, forecast28: 0 };
        // Bound the model's recursive multi-week output against the same
        // product's observed 28-day demand. This prevents compounding
        // regression errors from producing billions of forecast units.
        const observed28 = Math.max(0, Number(group.units28) || 0);
        const maxReasonable28 = Math.max(observed28, observed28 * 2);
        const forecast28 = Math.min(
          Math.max(0, Number(future.forecast28) || 0),
          maxReasonable28
        );
        const forecast14 = Math.min(
          Math.max(0, Number(future.forecast14) || 0),
          forecast28,
          Math.max(observed28, 0)
        );
        const forecast7 = Math.min(
          Math.max(0, Number(future.forecast7) || 0),
          forecast28,
          Math.max(observed28 * 0.5, 0)
        );
        return {
          ...group,
          forecast7,
          forecast14,
          forecast28,
          averageDaily: forecast28 / 28,
        };
      }).sort((a, b) => b.forecast7 - a.forecast7);
    })();
    lowStockItems = inventoryItems
      .filter(item => item.stockQuantityKnown !== false && item.quantity != null)
      .map(item => {
        const productKey = String(item.sku || item.name || "").trim().toLowerCase();
        const forecast = salesForecastRows.find(row => String(row.productId).trim().toLowerCase() === productKey);
        const quantity = Math.max(0, Number(item.quantity) || 0);
        if (forecast) {
          const indicativeGap14 = Math.max(0, Math.ceil(Number(forecast.forecast14 || 0) - quantity));
          return { ...item, forecast14: forecast.forecast14, indicativeGap14, alertReason: indicativeGap14 > 0 ? "14-day forecast demand exceeds current stock" : "14-day forecast demand is covered" };
        }
        const fallbackGap = Math.max(0, Math.ceil(Number(item.reorderAt || 0) - quantity));
        return { ...item, forecast14: null, indicativeGap14: fallbackGap, alertReason: "No linked sales forecast; using the product reorder threshold" };
      })
      .filter(item => item.indicativeGap14 > 0)
      .sort((a, b) => b.indicativeGap14 - a.indicativeGap14);
    const latestSalesDate = salesHistory.reduce((latest, record) => record.date > latest ? record.date : latest, "");
    const salesTrend = (() => {
      const byDate = new Map();
      salesHistory.forEach(record => byDate.set(record.date, (byDate.get(record.date) || 0) + Number(record.salesQuantity || 0)));
      const entries = Array.from(byDate.entries()).sort((a, b) => a[0].localeCompare(b[0]));
      if (!entries.length) return { points: "", chartPoints: [], labels: [], max: 0, total: 0 };
      const sampled = entries.filter((_, index) => index % Math.ceil(entries.length / 90) === 0 || index === entries.length - 1);
      const max = Math.max(...sampled.map(item => item[1]), 1);
      const chartPoints = sampled.map((item, index) => ({
        date: item[0],
        units: item[1],
        x: sampled.length === 1 ? 500 : (index / (sampled.length - 1)) * 1000,
        y: 120 - (item[1] / max) * 105
      }));
      const points = chartPoints.map(point => `${point.x},${point.y}`).join(" ");
      return { points, chartPoints, labels: [sampled[0][0], sampled[Math.floor(sampled.length / 3)][0], sampled[Math.floor(sampled.length * 2 / 3)][0], sampled[sampled.length - 1][0]], max, total: entries.reduce((sum, item) => sum + item[1], 0) };
    })();

    const analyticsProductIds = Array.from(new Set(salesHistory
      .map(row => String(row.productId ?? "").trim())
      .filter(Boolean))).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const activeAnalyticsProductId = analyticsProductIds.includes(String(selectedAnalyticsProductId).trim())
      ? String(selectedAnalyticsProductId).trim()
      : (analyticsProductIds[0] || "");
    const selectedProductSalesTrend = (() => {
      if (!activeAnalyticsProductId) return { productId: "", points: "", chartPoints: [], labels: [], max: 0, total: 0, recent28: 0 };
      const byDate = new Map();
      salesHistory.forEach(record => {
        if (String(record.productId ?? "").trim() !== activeAnalyticsProductId) return;
        byDate.set(record.date, (byDate.get(record.date) || 0) + Number(record.salesQuantity || 0));
      });
      const entries = Array.from(byDate.entries()).sort((a, b) => a[0].localeCompare(b[0]));
      if (!entries.length) return { points: "", chartPoints: [], labels: [], max: 0, total: 0, recent28: 0 };
      const sampled = entries.filter((_, index) => index % Math.ceil(entries.length / 90) === 0 || index === entries.length - 1);
      const max = Math.max(...sampled.map(([, units]) => units), 1);
      const chartPoints = sampled.map(([date, units], index) => ({
        date, units,
        x: sampled.length === 1 ? 500 : (index / (sampled.length - 1)) * 1000,
        y: 120 - (units / max) * 105
      }));
      const latestDate = entries[entries.length - 1][0];
      const cutoff = new Date(new Date(`${latestDate}T00:00:00Z`).getTime() - 27 * 86400000).toISOString().slice(0, 10);
      return {
        productId: activeAnalyticsProductId,
        points: chartPoints.map(point => `${point.x},${point.y}`).join(" "),
        chartPoints,
        labels: [sampled[0][0], sampled[Math.floor(sampled.length / 3)][0], sampled[Math.floor(sampled.length * 2 / 3)][0], sampled[sampled.length - 1][0]],
        max,
        total: entries.reduce((sum, [, units]) => sum + units, 0),
        recent28: entries.reduce((sum, [date, units]) => sum + (date >= cutoff && date <= latestDate ? units : 0), 0)
      };
    })();

    const analyticsLatestDate = salesHistory.reduce((latest, row) => row.date > latest ? row.date : latest, "");
    const analyticsCutoff = analyticsLatestDate
      ? new Date(new Date(`${analyticsLatestDate}T00:00:00Z`).getTime() - 27 * 86400000).toISOString().slice(0, 10)
      : "";
    const recentSalesByProduct = salesHistory.reduce((map, row) => {
      if (analyticsCutoff && row.date >= analyticsCutoff && row.date <= analyticsLatestDate) {
        map.set(row.productId, (map.get(row.productId) || 0) + Number(row.salesQuantity || 0));
      }
      return map;
    }, new Map());
    const analyticsSales28 = salesHistory
      .filter(row => analyticsCutoff && row.date >= analyticsCutoff && row.date <= analyticsLatestDate)
      .reduce((sum, row) => sum + Number(row.salesQuantity || 0), 0);
    const analyticsCategoryValues = Object.entries(inventoryItems.reduce((map, item) => {
      const key = item.category || "Uncategorized";
      map[key] = (map[key] || 0) + Math.max(0, Number(item.quantity || 0)) * Math.max(0, Number(item.unitCost || 0));
      return map;
    }, {})).sort((a, b) => b[1] - a[1]);
    const analyticsCategoryMax = Math.max(1, ...analyticsCategoryValues.map(([, value]) => value));
    const knownSalesProductIds = Array.from(new Set(salesHistory.map(row => String(row.productId).trim())));
    const deadStockCandidates = inventoryItems.filter(item => {
      if (item.stockQuantityKnown === false || Number(item.quantity || 0) <= 0) return false;
      const productKeys = [item.sku, item.name].filter(Boolean).map(value => String(value).trim().toLowerCase());
      const matchedSalesId = knownSalesProductIds.find(id => productKeys.includes(id.toLowerCase()));
      return Boolean(matchedSalesId) && (recentSalesByProduct.get(matchedSalesId) || 0) === 0;
    });
    const inventoryActionCandidates = inventoryItems.map(item => {
      const keys = [item.sku, item.name].filter(Boolean).map(value => String(value).trim().toLowerCase());
      const productId = knownSalesProductIds.find(id => keys.includes(id.toLowerCase()));
      if (!productId || item.stockQuantityKnown === false) return null;
      const recentUnits = Number(recentSalesByProduct.get(productId) || 0);
      const onHand = Math.max(0, Number(item.quantity || 0));
      const daysOfCover = recentUnits > 0 ? onHand / (recentUnits / 28) : Infinity;
      if (recentUnits === 0 && onHand > 0) return { ...item, recentUnits, daysOfCover, action: "Pause repurchase", reason: "No matched sales in the latest 28 days" };
      if (recentUnits > 0 && daysOfCover >= 56 && onHand > 0) return { ...item, recentUnits, daysOfCover, action: "Downsize next order", reason: `About ${Math.round(daysOfCover)} days of stock at the recent sales rate` };
      return null;
    }).filter(Boolean).sort((a, b) => (b.daysOfCover === Infinity ? 1e9 : b.daysOfCover) - (a.daysOfCover === Infinity ? 1e9 : a.daysOfCover));
    // Compare the latest 28-day sales window with the previous 28 days to flag slowing products.
    const previousSalesCutoff = analyticsLatestDate
      ? new Date(new Date(`${analyticsLatestDate}T00:00:00Z`).getTime() - 55 * 86400000).toISOString().slice(0, 10)
      : "";
    const previousSalesEnd = analyticsLatestDate
      ? new Date(new Date(`${analyticsLatestDate}T00:00:00Z`).getTime() - 28 * 86400000).toISOString().slice(0, 10)
      : "";
    const previousSalesByProduct = salesHistory.reduce((map, row) => {
      if (previousSalesCutoff && row.date >= previousSalesCutoff && row.date <= previousSalesEnd) {
        map.set(String(row.productId).trim(), (map.get(String(row.productId).trim()) || 0) + Number(row.salesQuantity || 0));
      }
      return map;
    }, new Map());
    const slowSalesRecommendations = inventoryItems.map(item => {
      const keys = [item.sku, item.name].filter(Boolean).map(value => String(value).trim().toLowerCase());
      const productId = knownSalesProductIds.find(id => keys.includes(id.toLowerCase()));
      if (!productId || item.stockQuantityKnown === false || Number(item.quantity || 0) <= 0) return null;
      const previousUnits = Number(previousSalesByProduct.get(productId) || 0);
      const recentUnits = Number(recentSalesByProduct.get(productId) || 0);
      if (previousUnits < 5) return null;
      const declinePercent = Math.max(0, ((previousUnits - recentUnits) / previousUnits) * 100);
      if (declinePercent < 25) return null;
      const discountSuggestion = declinePercent >= 60 ? "Consider 15–20% off" : declinePercent >= 40 ? "Consider 10–15% off" : "Consider 5–10% off";
      return { ...item, previousUnits, recentUnits, declinePercent, discountSuggestion,
        reason: `Sales fell ${Math.round(declinePercent)}% versus the previous 28 days` };
    }).filter(Boolean).sort((a, b) => b.declinePercent - a.declinePercent);
    const analyticsReportRows = [
      ["Metric", "Value"],
      ["Products tracked", inventoryItems.length],
      ["Stock units", totalUnits],
      ["Inventory value", inventoryValue.toFixed(2)],
      ["Low-stock products", lowStockItems.length],
      ["Sales units (latest 28 days)", analyticsSales28],
      ["Sales history records", salesHistory.length],
      ["Products with zero sales in matched latest 28-day window", deadStockCandidates.length],
      [],
      ["Product", "SKU", "Category", "Quantity", "Unit cost", "Stock value", "Reorder threshold", "Supplier"],
      ...inventoryItems.map(item => [item.name, item.sku, item.category, item.quantity, item.unitCost, (Number(item.quantity || 0) * Number(item.unitCost || 0)).toFixed(2), item.reorderAt, item.supplier || ""])
    ];
    const exportAnalyticsReport = () => {
      const csv = analyticsReportRows.map(row => row.map(value => {
        const cell = String(value ?? "");
        return `"${cell.replace(/"/g, '""')}"`;
      }).join(",")).join("\n");     const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `smartstock-analytics-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    };

    const updateCsvReviewRow = (index, field, value) => setCsvReview(current => current ? ({...current, rows: current.rows.map((row, i) => i === index ? {...row, [field]: ["quantity","reorderAt","unitCost"].includes(field) ? value : value} : row)}) : current);
    const finalizeCsvImport = () => {
      if (!csvReview?.rows?.length) return;
      const valid = csvReview.rows.filter(row => row._include !== false);
      const normalizeKey = item => `${String(item.sku || "").trim().toLowerCase()}::${String(item.location || "").trim().toLowerCase()}`;
      const seen = new Set();
      for (const row of valid) {
        if (!String(row.name || "").trim() || !String(row.sku || "").trim() || !Number.isInteger(Number(row.quantity)) || Number(row.quantity) < 0 || !Number.isInteger(Number(row.reorderAt)) || Number(row.reorderAt) < 0 || !Number.isFinite(Number(row.unitCost)) || Number(row.unitCost) < 0) {
          setInventoryNotice(`Fix the name, SKU, stock, reorder level, and unit cost for ${row.name || "a selected row"} before importing.`);
          return;
        }
        const key = normalizeKey(row);
        if (seen.has(key)) {
          setInventoryNotice(`Two selected rows still share SKU ${row.sku} at the same location. Remove one or edit its SKU/location.`);
          return;
        }
        seen.add(key);
      }
      const adds = valid.filter(row => row._action === "add");
      const updates = valid.filter(row => row._action === "update");
      if (!valid.length) {
        setInventoryNotice("No rows selected. Select at least one product row to import.");
        return;
      }
      if (csvReview.hasSalesHistory && csvReview.salesRecords?.length) {
        setSalesHistory(current => {
          const merged = new Map(current.map(record => [`${record.productId}::${record.storeId}::${record.date}`, record]));
          csvReview.salesRecords.forEach(record => merged.set(`${record.productId}::${record.storeId}::${record.date}`, record));
          return Array.from(merged.values()).sort((a,b) => String(a.date).localeCompare(String(b.date)));
        });
      }
      const importedAt = new Date().toISOString();
      setInventoryItems(current => {
        // Index current records by stable business key as well as ID. This prevents
        // a stale/missing preview ID from creating a second copy of an existing SKU.
        const next = [...current];
        valid.forEach(row => {
          const key = normalizeKey(row);
          const byId = row._matchedId != null
            ? next.findIndex(item => String(item.id) === String(row._matchedId))
            : -1;
          const byKey = next.findIndex(item => normalizeKey(item) === key);
          const at = byKey >= 0 ? byKey : byId;
          const existing = at >= 0 ? next[at] : null;
          const clean = {
            ...(existing || {}),
            id: existing?.id ?? row._matchedId ?? `csv-${Date.now()}-${Math.random().toString(36).slice(2,8)}`,
            csvImported: true,
            _csvImportSnapshot: existing ? (existing._csvImportSnapshot || (existing.csvImported ? null : { ...existing })) : null,
            name: String(row.name).trim(),
            sku: String(row.sku).trim(),
            category: String(row.category || "General").trim(),
            quantity: Number(row.quantity),
            reorderAt: Number(row.reorderAt),
            unitCost: Number(row.unitCost),
            supplier: String(row.supplier || "").trim(),
            location: String(row.location || "").trim(),
            description: String(row.description || "").trim(),
            updatedAt: importedAt
          };
          if (at >= 0) next[at] = clean;
          else next.push(clean);
        });
        // Deduplicate any legacy duplicates introduced by older imports, keeping
        // the latest occurrence and its updated values.
        const unique = new Map();
        next.forEach(item => unique.set(normalizeKey(item), item));
        return Array.from(unique.values());
      });
      setActivityLog(log => [{ id: Date.now(), message: "CSV import completed", detail: `${adds.length} products added · ${updates.length} matched rows updated · ${csvReview.collapsedRows} repeated rows consolidated${csvReview.hasSalesHistory ? ` · ${csvReview.salesRecords.length} sales records imported` : ""}`, at: importedAt }, ...log].slice(0, 50));
      setInventoryNotice(`Import complete: ${adds.length} new products added, ${updates.length} matched products updated. Inventory value and stock status will recalculate from the imported quantities and unit costs.`);
      setCsvReview(null);
      setCsvReviewFile("");
    };

    return (
      <div className={`workspace-page ${theme}`}>
        {csvReview && <div className="csv-review-backdrop" role="presentation"><section className="csv-review-modal" role="dialog" aria-modal="true" aria-labelledby="csv-review-title">
          <div className="csv-review-head"><div><span className="workspace-eyebrow">IMPORT PREVIEW · {csvReviewFile}</span><h2 id="csv-review-title">Review changes before importing</h2><p>Nothing has been changed yet. Edit any field, untick rows you don't want, then confirm.</p></div><button type="button" className="workspace-icon-button" onClick={() => {setCsvReview(null);setCsvReviewFile("");}} aria-label="Cancel import">×</button></div>
          <div className="csv-review-summary"><div><strong>{csvReview.sourceRows}</strong><span>source rows</span></div><div><strong>{csvReview.rows.length}</strong><span>unique records after consolidation</span></div><div><strong>{csvReview.collapsedRows}</strong><span>repeated rows consolidated</span></div><div><strong>{csvReview.rows.filter(r=>r._action==="update").length}</strong><span>existing records matched</span></div>{csvReview.hasSalesHistory && <div><strong>{csvReview.salesRecords.length}</strong><span>sales history records</span></div>}</div>
          <div className="csv-review-notice"><strong>Detected changes</strong><ul><li>Mapped CSV headers to SmartStock product fields automatically.</li><li>Repeated product/store records are consolidated; for dated snapshots the latest stock record is retained.</li>{csvReview.hasSalesHistory && <li>Detected dated sales history. {csvReview.salesRecords.length} product/store/date sales records will be saved separately for future forecasting; they will not be treated as inventory rows.</li>}{csvReview.hasStore && <li>Store/location values are retained in the Location field so products at different stores remain separate.</li>}<li>Rows matching an existing SKU are marked as updates; other rows will be added.</li></ul></div>
          <div className="csv-review-table-wrap"><table className="csv-review-table"><thead><tr><th>Include</th><th>Action</th><th>Product name</th><th>SKU / ID</th><th>Category</th><th>Stock</th><th>Reorder level</th><th>Unit cost (₹)</th><th>Supplier</th><th>Store / location</th></tr></thead><tbody>{csvReview.rows.map((row,index)=><tr key={`${row.id}-${index}`}><td><input aria-label={`Include ${row.name}`} type="checkbox" checked={row._include !== false} onChange={e=>updateCsvReviewRow(index,"_include",e.target.checked)} /></td><td><span className={`csv-review-action ${row._action}`}>{row._action === "update" ? "Update" : "Add"}</span></td>{[["name","text"],["sku","text"],["category","text"],["quantity","number"],["reorderAt","number"],["unitCost","number"],["supplier","text"],["location","text"]].map(([field,type])=><td key={field}><input aria-label={`${field} for ${row.name}`} type={type} min={type==="number"?"0":undefined} step={field==="unitCost"?"0.01":type==="number"?"1":undefined} value={row[field] ?? ""} onChange={e=>updateCsvReviewRow(index,field,e.target.value)} /></td>)}</tr>)}</tbody></table></div>
          <div className="csv-review-foot"><span>Nothing is applied until you confirm. Sales history is stored separately from inventory.</span><div><button type="button" className="workspace-cancel-button" onClick={()=>{setCsvReview(null);setCsvReviewFile("");}}>Cancel</button><button type="button" className="workspace-add-button" onClick={finalizeCsvImport}>Confirm and import {csvReview.rows.filter(r=>r._include!==false).length} rows</button></div></div>
        </section></div>}
        <header className="workspace-topbar">
          <button type="button" className="workspace-brand" onClick={() => setScreen("dashboard")}><span>📦</span> SmartStock</button>
          <div className="workspace-top-actions">
            <label className="workspace-language-picker" aria-label="Website language"><span>🌐</span><select value={language} onChange={(event) => setLanguage(event.target.value)}><option value="en">English</option><option value="hi">हिन्दी</option><option value="es">Español</option><option value="fr">Français</option><option value="de">Deutsch</option><option value="mr">मराठी</option><option value="bn">বাংলা</option><option value="ta">தமிழ்</option><option value="te">తెలుగు</option><option value="gu">ગુજરાતી</option><option value="kn">ಕನ್ನಡ</option><option value="ml">മലയാളം</option><option value="pa">ਪੰਜਾਬੀ</option><option value="ur">اردو</option></select></label>
            <span className="workspace-user"><i>{(currentUser?.email || email || "S").charAt(0).toUpperCase()}</i><span>{currentUser?.email || email || "Signed-in user"}<small>{t("Inventory workspace")}</small></span></span>
            {renderThemeSwitch("inline")}
            <button className="workspace-signout" onClick={handleLogout}>{t("Sign out")}</button>
          </div>
        </header>
        <div className="workspace-layout">
          <aside className="workspace-sidebar" aria-label="Main navigation">
            <div className="workspace-sidebar-brand"><span>⬡</span><div><strong>SmartStock</strong><small>{t("Inventory workspace")}</small></div></div>
            <span className="workspace-nav-label">{t("WORKSPACE")}</span>
            {[{id:"overview",icon:"▦",label:t("Overview"),target:"workspace-overview"},{id:"products",icon:"▤",label:t("Products"),target:"workspace-inventory"},{id:"analytics",icon:"▥",label:t("Analytics"),target:"workspace-analytics"},{id:"forecasting",icon:"↗",label:t("Forecasting"),target:"workspace-forecasting"},{id:"activity",icon:"↻",label:t("Activity log"),target:"workspace-activity"},{id:"alerts",icon:"⚑",label:t("Low-stock alerts"),target:"workspace-alerts"}].map(link=><button key={link.id} type="button" className={workspaceSection===link.id?"active":""} onClick={()=>{setWorkspaceSection(link.id);setShowProductForm(false);setSelectedProductId(null);window.scrollTo({top:0,behavior:"smooth"});}}><span>{link.icon}</span>{link.label}{link.id==="alerts"&&lowStockItems.length>0&&<i className="workspace-nav-count">{lowStockItems.length}</i>}</button>)}
            <div className="workspace-sidebar-tip"><strong>{t("Quick tip")}</strong><p>Use Analytics to spot low stock and high-value products before they become a problem.</p></div>
          </aside>
        <main className="workspace-main">
          <div className="workspace-heading"><div><span className="workspace-eyebrow">SMARTSTOCK WORKSPACE</span><h1>{{overview:"Overview",products:"Product inventory",analytics:"Smart analytics",forecasting:"Demand forecasting",activity:"Activity log",alerts:"Low-stock alerts"}[workspaceSection]}</h1><p>{{overview:"Your inventory at a glance.",products:"Manage products, stock levels, imports and suppliers.",analytics:"Understand stock value, sales performance and product trends.",forecasting:"Explore sales history and future demand predictions.",activity:"Review changes and stock movements across your workspace.",alerts:"Products that may need replenishment based on demand."}[workspaceSection]}</p></div><div className="workspace-heading-actions"><button type="button" className={`workspace-refresh-button ${isRefreshing ? "is-refreshing" : ""}`} onClick={refreshInventory} title="Refresh inventory and forecasting data" aria-label="Refresh inventory and forecasting data" disabled={isRefreshing}><span aria-hidden="true">↻</span> {isRefreshing ? "Refreshing…" : "Refresh"}</button>{workspaceSection === "products" && <button type="button" className="workspace-add-button" onClick={() => showProductForm ? setShowProductForm(false) : openNewProduct()}>＋ {t("Add product")}</button>}</div></div>
          <div className="workspace-demo-note" style={{display:["overview","products"].includes(workspaceSection)?"":"none"}}> <span>ⓘ</span><p><strong>{t("Local demo workspace.")}</strong> Inventory is saved in this browser and will remain after refreshes on this device. It is not cloud-synced or shared between users yet. CSV import/export is available for transferring records; connect Firestore before using this workspace as a shared or production inventory system.</p></div>
          {inventoryMergeNotice && ["overview","products"].includes(workspaceSection) && <div className="workspace-notice inventory-merge-notice" role="status"><span>{inventoryMergeNotice}</span><button type="button" onClick={() => setInventoryMergeNotice("")} aria-label="Dismiss merge summary">×</button></div>}
          {inventoryNotice && ["overview","products"].includes(workspaceSection) && <div className="workspace-notice" role="status"><span>{inventoryNotice}</span><button type="button" onClick={() => setInventoryNotice("")} aria-label="Dismiss message">×</button></div>}
          {showProductForm && workspaceSection === "products" && <form className="workspace-product-form" onSubmit={addInventoryItem}>
            <div className="workspace-form-heading"><div><span className="workspace-eyebrow">{editingProductId !== null ? "EDIT PRODUCT" : "NEW ITEM"}</span><h2>{editingProductId !== null ? "Update product details" : "Add a product"}</h2><p>Keep product identifiers, stock levels, and supplier details consistent.</p></div><button type="button" className="workspace-icon-button" onClick={() => { setShowProductForm(false); setEditingProductId(null); }} aria-label="Close product form">×</button></div>
            <div className="workspace-form-grid">
              <label>Product name<input value={productDraft.name} onChange={(e) => setProductDraft({ ...productDraft, name: e.target.value })} placeholder="e.g. Wireless keyboard" required /></label>
              <label>SKU / product code<input value={productDraft.sku} onChange={(e) => setProductDraft({ ...productDraft, sku: e.target.value })} placeholder="e.g. SS-1005" required /></label>
              <label>Category<input value={productDraft.category} onChange={(e) => setProductDraft({ ...productDraft, category: e.target.value })} placeholder="e.g. Accessories" /></label>
              <label>Quantity in stock<input type="number" min="0" step="1" value={productDraft.quantity} onChange={(e) => setProductDraft({ ...productDraft, quantity: e.target.value })} placeholder="0" required /></label>
              <label>Reorder threshold<input type="number" min="0" step="1" value={productDraft.reorderAt} onChange={(e) => setProductDraft({ ...productDraft, reorderAt: e.target.value })} required /></label>
              <label>Unit cost (₹)<input type="number" min="0" step="0.01" value={productDraft.unitCost} onChange={(e) => setProductDraft({ ...productDraft, unitCost: e.target.value })} placeholder="0.00" /></label>
              <label>Supplier<input value={productDraft.supplier} onChange={(e) => setProductDraft({ ...productDraft, supplier: e.target.value })} placeholder="Supplier or vendor" /></label>
              <label>Storage location<input value={productDraft.location} onChange={(e) => setProductDraft({ ...productDraft, location: e.target.value })} placeholder="e.g. Aisle B · Shelf 2" /></label>
              <label className="workspace-form-full">Product image URL<input type="url" value={productDraft.imageUrl} onChange={(e) => setProductDraft({ ...productDraft, imageUrl: e.target.value })} placeholder="https://example.com/product-image.jpg" /></label>
              {productDraft.imageUrl && <div className="workspace-form-full inventory-image-preview"><img src={productDraft.imageUrl} alt="Product preview" onError={(e) => { e.currentTarget.style.display = "none"; }} /><span>Image preview</span></div>}
              <label className="workspace-form-full">Product notes<textarea rows="3" value={productDraft.description} onChange={(e) => setProductDraft({ ...productDraft, description: e.target.value })} placeholder="Specifications, variant, or handling notes" /></label>
            </div>
            <div className="workspace-form-actions">{editingProductId !== null && inventoryItems.find((item) => String(item.id) === String(editingProductId)) && <><button type="button" className="workspace-cancel-button" onClick={() => { const item = inventoryItems.find((product) => String(product.id) === String(editingProductId)); if (item) adjustStock(item); }}>Adjust stock</button><button type="button" className="workspace-cancel-button danger" onClick={() => { const item = inventoryItems.find((product) => String(product.id) === String(editingProductId)); if (item) removeProduct(item); setShowProductForm(false); setEditingProductId(null); }}>Remove item</button></>}<button type="button" className="workspace-cancel-button" onClick={() => { setShowProductForm(false); setEditingProductId(null); }}>Cancel</button><button type="submit" className="workspace-add-button">{editingProductId !== null ? "Save changes" : "Add product"}</button></div>
          </form>}
          <section style={{display:workspaceSection === "overview" ? "" : "none"}} className="workspace-metrics workspace-metrics-advanced" aria-label="Inventory summary"><article><span className="workspace-metric-icon">▦</span><span className="workspace-metric-label">Products tracked</span><strong>{inventoryItems.length}</strong><small>Unique product records</small></article><article><span className="workspace-metric-icon mint">□</span><span className="workspace-metric-label">Units in stock</span><strong>{totalUnits.toLocaleString()}</strong><small>Across all products</small></article><article><span className="workspace-metric-icon blue">₹</span><span className="workspace-metric-label">Inventory value</span><strong>{money(inventoryValue)}</strong><small>Quantity × unit cost</small></article><article className={lowStockItems.length ? "needs-attention" : ""}><span className="workspace-metric-icon amber">!</span><span className="workspace-metric-label">Needs attention</span><strong>{lowStockItems.length}</strong><small>At or below reorder threshold</small></article></section>
          <section className="overview-dashboard" style={{display:workspaceSection === "overview" ? "" : "none"}} aria-label="SmartStock overview dashboard">
            <div className="overview-welcome-card"><div className="overview-welcome-content"><span className="workspace-eyebrow">YOUR INVENTORY, AT A GLANCE</span><h2>Good to see you back.</h2><p>Stay ahead of stock changes, keep products organized, and make smarter replenishment decisions.</p><div className="overview-actions"><button type="button" className="overview-primary-action" onClick={() => openNewProduct()}>＋ Add a product</button><button type="button" className="overview-secondary-action" onClick={() => setWorkspaceSection("analytics")}>Explore analytics ↗</button></div></div><div className="overview-hero-art" aria-hidden="true"><div className="overview-orbit orbit-one"></div><div className="overview-orbit orbit-two"></div><div className="overview-hero-box">▦</div><span className="overview-float-chip chip-top">LIVE INVENTORY</span><span className="overview-float-chip chip-bottom">SMART STOCK CONTROL</span></div></div>
            <div className="overview-section-heading"><div><span className="workspace-eyebrow">QUICK SNAPSHOT</span><h2>What needs your attention?</h2></div><button type="button" onClick={() => setWorkspaceSection("alerts")}>View all alerts →</button></div>
            <div className="overview-lower-grid">
              <article className="overview-widget"><div className="overview-widget-heading"><div><span className="overview-widget-icon alert-icon">!</span><div><h3>Stock to review</h3><p>Products that may need replenishment</p></div></div><span className="overview-widget-count">{lowStockItems.length}</span></div>{lowStockItems.length ? <div className="overview-alert-list">{lowStockItems.slice(0,4).map(item => <div className="overview-alert-row" key={item.id}><span className="overview-product-symbol">▦</span><div><strong>{item.name}</strong><small>{item.sku || "No SKU"}</small></div><b>{Number(item.quantity || 0)} left</b></div>)}</div> : <div className="overview-empty-state"><span>✓</span><strong>You're all caught up</strong><p>No products currently need attention.</p></div>}<button type="button" className="overview-widget-link" onClick={() => setWorkspaceSection("alerts")}>Open stock alerts →</button></article>
              <article className="overview-widget"><div className="overview-widget-heading"><div><span className="overview-widget-icon category-icon">◈</span><div><h3>Inventory mix</h3><p>How your products are categorized</p></div></div></div>{Object.entries(inventoryItems.reduce((map,item)=>{const key=item.category || "Uncategorized";map[key]=(map[key]||0)+1;return map;},{})).sort((a,b)=>b[1]-a[1]).slice(0,5).length ? <div className="overview-category-list">{Object.entries(inventoryItems.reduce((map,item)=>{const key=item.category || "Uncategorized";map[key]=(map[key]||0)+1;return map;},{})).sort((a,b)=>b[1]-a[1]).slice(0,5).map(([category,count])=><div className="overview-category-row" key={category}><div><strong>{category}</strong><span>{count} products</span></div><div className="overview-category-track"><i style={{width:`${Math.max(3,count/Math.max(1,inventoryItems.length)*100)}%`}} /></div></div>)}</div> : <div className="overview-empty-state"><span>◈</span><strong>No categories yet</strong><p>Add products to see your inventory mix.</p></div>}<button type="button" className="overview-widget-link" onClick={() => setWorkspaceSection("products")}>Manage products →</button></article>
            </div>
          </section>
          <section style={{display:workspaceSection === "products" ? "" : "none"}} className="workspace-panel workspace-inventory-panel" id="workspace-inventory">
            <div className="workspace-panel-heading"><div><span className="workspace-eyebrow">STOCK CONTROL</span><h2>Product inventory</h2><p>Search, sort, inspect, and maintain every product from one table.</p></div><span className="workspace-count">{filteredItems.length} of {inventoryItems.length} products</span></div>
            <div className="workspace-toolbar"><label className="workspace-search"><span>⌕</span><input aria-label="Search inventory" value={inventorySearch} onChange={(e) => setInventorySearch(e.target.value)} placeholder="Search name, SKU, category, supplier, or location…" /></label><div className="workspace-filters" aria-label="Filter inventory">{[{ value: "all", label: "All items" }, { value: "low", label: "Low stock" }, { value: "out", label: "Out of stock" }, { value: "healthy", label: "Healthy" }].map((option) => <button key={option.value} type="button" className={inventoryFilter === option.value ? "active" : ""} onClick={() => setInventoryFilter(option.value)}>{option.label}</button>)}</div></div>
            {selectedInventoryIds.length > 0 && <div className="inventory-bulk-bar"><strong>{selectedInventoryIds.length} selected</strong><button type="button" onClick={bulkEditInventory}>Bulk edit category</button><button type="button" className="danger" onClick={bulkDeleteInventory}>Delete selected</button><button type="button" onClick={() => setSelectedInventoryIds([])}>Clear selection</button></div>}
            <div className="workspace-data-actions"><div><strong>Move data in or out</strong><span>CSV files make it easier to back up records or bring in a product list.</span></div><div className="workspace-data-buttons"><label className="workspace-import-button">Import CSV<input type="file" accept=".csv,text/csv" onChange={importInventoryCsv} /></label><button type="button" className="workspace-export-button" onClick={exportInventoryCsv}>↓ Export CSV</button><button type="button" className="workspace-cancel-button danger" onClick={removeImportedSalesData} disabled={!salesHistory.length && !inventoryItems.some(item => item.csvImported || /^(sales-|csv-|import-)/.test(String(item.id || "")))}>Remove imported data</button></div></div>
            <div className="workspace-table-wrap"><table className="workspace-table workspace-table-advanced"><thead><tr>
              <th><input type="checkbox" aria-label="Select all products on this page" checked={pageInventoryItems.length > 0 && pageInventoryItems.every(item => selectedInventoryIds.some(id => String(id) === String(item.id)))} onChange={e => togglePageSelection(e.target.checked, pageInventoryItems)} /></th>
              {[{key:"name",label:"Product"},{key:"sku",label:"SKU"},{key:"category",label:"Category"},{key:"quantity",label:"On hand"},{key:"unitCost",label:"Unit cost"},{key:"supplier",label:"Supplier"},{key:"location",label:"Location"}].map((col) => <th key={col.key}><button type="button" className="workspace-sort-button" onClick={() => setSort(col.key)}>{col.label}<span>{inventorySort.key === col.key ? (inventorySort.direction === "asc" ? "↑" : "↓") : "↕"}</span></button></th>)}<th>Status</th><th>Actions</th>
            </tr></thead><tbody>{pageInventoryItems.map((item) => { const stockUnknown = item.stockQuantityKnown === false || item.quantity == null; const isOut = !stockUnknown && Number(item.quantity) === 0; const isLow = !stockUnknown && !isOut && Number(item.quantity) <= Number(item.reorderAt); return <tr key={item.id}>
              <td><input type="checkbox" aria-label={`Select ${item.name}`} checked={selectedInventoryIds.some(id => String(id) === String(item.id))} onChange={() => toggleInventorySelection(item.id)} /></td>
              <td><button type="button" className="workspace-product-open" onClick={() => setSelectedProductId(item.id)}>{item.imageUrl ? <img className="workspace-product-avatar-image" src={item.imageUrl} alt="" /> : <span className="workspace-product-avatar">📦</span>}<span><strong>{item.name}</strong><small>{item.description || "View product details"}</small></span></button></td>
              <td className="workspace-sku">{item.sku}</td><td>{item.category || "General"}</td><td><strong>{stockUnknown ? "Not set" : Number(item.quantity).toLocaleString()}</strong><small className="workspace-threshold">{stockUnknown ? "Enter actual stock" : `Reorder at ${item.reorderAt}`}</small></td><td>{money(item.unitCost)}</td><td>{item.supplier || <span className="workspace-cell-muted">Not set</span>}</td><td>{item.location || <span className="workspace-cell-muted">Not set</span>}</td>
              <td><span className={`workspace-status ${stockUnknown ? "unknown" : isOut ? "out" : isLow ? "low" : "healthy"}`}><i />{stockUnknown ? "Stock not set" : isOut ? "Out of stock" : isLow ? "Low stock" : "Healthy"}</span></td>
              <td><div className="workspace-row-actions"><button type="button" onClick={() => setSelectedProductId(item.id)}>Details</button></div></td>
            </tr>; })}</tbody></table>{filteredItems.length === 0 && <div className="workspace-empty"><span>⌕</span><h3>No products found</h3><p>Try a different search or filter, or add a product to your workspace.</p><button type="button" className="workspace-cancel-button" onClick={() => { setInventorySearch(""); setInventoryFilter("all"); }}>Clear filters</button></div>}</div>
            {filteredItems.length > INVENTORY_PAGE_SIZE && <div className="inventory-pagination"><span>Page {safeInventoryPage} of {totalInventoryPages} · {filteredItems.length} products</span><div><button type="button" disabled={safeInventoryPage <= 1} onClick={() => setInventoryPage(page => Math.max(1, page - 1))}>← Previous</button><button type="button" disabled={safeInventoryPage >= totalInventoryPages} onClick={() => setInventoryPage(page => Math.min(totalInventoryPages, page + 1))}>Next →</button></div></div>}
            <div className="workspace-table-foot"><span>Showing {pageInventoryItems.length} of {filteredItems.length} filtered product{filteredItems.length === 1 ? "" : "s"}</span><span>Click a product name or Details to inspect its record.</span></div>
          </section>

          <section style={{display:workspaceSection === "analytics" ? "" : "none"}} className="workspace-analytics-dashboard" id="workspace-analytics">
            <div className="workspace-panel analytics-overview-panel">
              <div className="workspace-panel-heading analytics-main-heading">
                <div><span className="workspace-eyebrow">BUSINESS INTELLIGENCE</span><h2>Smart analytics & dashboard</h2><p>A live view of inventory health, stock value, sales activity and products that may need attention.</p></div>
                <button type="button" className="analytics-export-button" onClick={exportAnalyticsReport}>↓ Export report</button>
              </div>
              <div className="analytics-metric-grid">
                <article className="analytics-metric-card"><span className="analytics-metric-icon">▦</span><div><small>Products tracked</small><strong>{inventoryItems.length.toLocaleString()}</strong><em>Active inventory records</em></div></article>
                <article className="analytics-metric-card"><span className="analytics-metric-icon">◈</span><div><small>Total stock units</small><strong>{totalUnits.toLocaleString()}</strong><em>On-hand quantity</em></div></article>
                <article className="analytics-metric-card"><span className="analytics-metric-icon">₹</span><div><small>Inventory value</small><strong>{money(inventoryValue)}</strong><em>Quantity × unit cost</em></div></article>
                <article className="analytics-metric-card"><span className="analytics-metric-icon">⚑</span><div><small>Low-stock products</small><strong>{lowStockItems.length}</strong><em>{inventoryItems.length ? Math.round(lowStockItems.length / inventoryItems.length * 100) : 0}% of tracked products</em></div></article>
              </div>
            </div>

            <div className="analytics-two-column">
              <article className="workspace-panel analytics-chart-panel">
                <div className="workspace-panel-heading"><div><span className="workspace-eyebrow">STOCK DISTRIBUTION</span><h2>Inventory value by category</h2><p>Where the current on-hand value is concentrated.</p></div></div>
                {analyticsCategoryValues.length ? <div className="analytics-category-list">{analyticsCategoryValues.map(([category, value]) => <div className="analytics-category-row" key={category}><div><strong>{category}</strong><span>{money(value)}</span></div><div className="analytics-category-track"><i style={{ width: `${Math.max(2, value / analyticsCategoryMax * 100)}%` }} /></div></div>)}</div> : <p className="analytics-empty">Add products to see category value distribution.</p>}
              </article>
              <article className="workspace-panel analytics-chart-panel">
                <div className="workspace-panel-heading analytics-product-heading"><div><span className="workspace-eyebrow">PRODUCT PERFORMANCE</span><h2>Sales trend by product</h2><p>Choose one product to inspect its daily sales across all stores.</p></div>
                  {analyticsProductIds.length > 0 && <label className="analytics-product-select-label">Select product
                    <select className="analytics-product-select" value={activeAnalyticsProductId} onChange={event => setSelectedAnalyticsProductId(event.target.value)}>
                      {analyticsProductIds.map(productId => <option key={productId} value={productId}>{productId}</option>)}
                    </select>
                  </label>}
                </div>
                {selectedProductSalesTrend.points ? <><div className="analytics-sales-total" key={`recent-${selectedProductSalesTrend.productId}`}><strong>{selectedProductSalesTrend.recent28.toLocaleString()}</strong><span>units sold by {selectedProductSalesTrend.productId} in its latest 28 days</span></div><div className="analytics-sales-chart" key={`chart-${selectedProductSalesTrend.productId}`}><svg viewBox="0 0 1000 140" preserveAspectRatio="none" role="img" aria-label={`Daily sales trend for ${selectedProductSalesTrend.productId}`}><polygon points={`0,140 ${selectedProductSalesTrend.points} 1000,140`} /><polyline points={selectedProductSalesTrend.points} pathLength="1" /></svg></div><div className="analytics-date-labels"><span>{selectedProductSalesTrend.labels[0]}</span><span>{selectedProductSalesTrend.labels[3]}</span></div><p className="analytics-product-total">Total imported sales for {selectedProductSalesTrend.productId}: <strong>{selectedProductSalesTrend.total.toLocaleString()} units</strong></p></> : <p className="analytics-empty">No sales history available yet. Import a sales CSV from Product Inventory.</p>}
              </article>
            </div>

            <div className="analytics-two-column">
              <article className="workspace-panel analytics-chart-panel">
                <div className="workspace-panel-heading"><div><span className="workspace-eyebrow">DEMAND OUTLOOK</span><h2>Sales vs predicted demand</h2><p>Latest 28-day observed sales compared with the model's next 28-day forecast.</p></div></div>
                {salesForecastRows.length ? <div className="analytics-forecast-comparison">{salesForecastRows.map(row => { const actual = Number(row.units28 || 0); const predicted = Number(row.forecast28 || 0); const max = Math.max(1, actual, predicted); return <div className="analytics-comparison-row" key={row.productId}><div><strong>{row.productId}</strong><span>Actual {actual.toLocaleString()} · Forecast {predicted.toLocaleString(undefined,{maximumFractionDigits:1})}</span></div><div className="analytics-comparison-bars"><i className="actual" style={{ width: `${actual / max * 100}%` }} /><i className="predicted" style={{ width: `${predicted / max * 100}%` }} /></div></div>})}<div className="analytics-legend"><span><i className="actual" /> Actual · last 28 days</span><span><i className="predicted" /> Predicted · next 28 days</span></div></div> : <p className="analytics-empty">Import valid sales history to compare actual sales with predicted demand.</p>}
              </article>
              <article className="workspace-panel analytics-insights-panel">
                <div className="workspace-panel-heading"><div><span className="workspace-eyebrow">ACTIONABLE INSIGHTS</span><h2>What needs attention?</h2><p>Three quick signals from your inventory and sales data.</p></div></div>
                <div className="analytics-insight-grid">
                  <div className={`analytics-insight-card ${lowStockItems.length ? "is-warning" : "is-good"}`}>
                    <div className="analytics-insight-card-top"><span className="analytics-insight-icon">⚑</span><span className="analytics-insight-status">{lowStockItems.length ? "ACTION NEEDED" : "HEALTHY"}</span></div>
                    <strong>{lowStockItems.length ? `${lowStockItems.length} low-stock products` : "Stock levels look good"}</strong>
                    <p>{lowStockItems.length ? `Review ${lowStockItems.slice(0,3).map(item => item.name).join(", ")}${lowStockItems.length > 3 ? " and others" : ""}.` : "No products are currently at or below their reorder threshold."}</p>
                  </div>
                  <div className={`analytics-insight-card ${deadStockCandidates.length ? "is-warning" : "is-neutral"}`}>
                    <div className="analytics-insight-card-top"><span className="analytics-insight-icon">◷</span><span className="analytics-insight-status">{deadStockCandidates.length ? "REVIEW" : "NO MATCHES"}</span></div>
                    <strong>{deadStockCandidates.length ? `${deadStockCandidates.length} possible slow movers` : "No confirmed slow movers"}</strong>
                    <p>{salesHistory.length ? "Based on exact SKU/name matches with zero sales in the latest 28-day window. Unmatched items are excluded." : "Import sales history to identify products with no recent matched sales."}</p>
                  </div>
                  <div className="analytics-insight-card is-info">
                    <div className="analytics-insight-card-top"><span className="analytics-insight-icon">◈</span><span className="analytics-insight-status">TOP CATEGORY</span></div>
                    <strong>{analyticsCategoryValues.length ? analyticsCategoryValues[0][0] : "Category data unavailable"}</strong>
                    <p>{analyticsCategoryValues.length ? `${money(analyticsCategoryValues[0][1])} in current stock value.` : "Add product categories and unit costs to calculate this insight."}</p>
                  </div>
                </div>
              </article>
            </div>

            <div className="workspace-panel analytics-value-leaders">
              <div className="workspace-panel-heading"><div><span className="workspace-eyebrow">VALUE LEADERS</span><h2>Highest-value products</h2><p>Products ranked by current quantity multiplied by unit cost.</p></div></div>
              {inventoryItems.length ? <div className="analytics-leader-grid">{[...inventoryItems].sort((a,b)=>(Number(b.quantity||0)*Number(b.unitCost||0))-(Number(a.quantity||0)*Number(a.unitCost||0))).slice(0,4).map((item,index)=><div className="analytics-leader-card" key={item.id}><span>#{index+1}</span><div><strong>{item.name}</strong><small>{item.quantity} units · {item.category || "Uncategorized"}</small></div><b>{money(Number(item.quantity||0)*Number(item.unitCost||0))}</b></div>)}</div> : <p className="analytics-empty">Your highest-value products will appear here.</p>}
            </div>
          </section>
          <section style={{display:workspaceSection === "forecasting" ? "" : "none"}} className="workspace-panel workspace-forecast-panel smartstock-forecast-redesign" id="workspace-forecasting">
            <div className="forecast-upload-hero forecast-upload-single-source">
              <div className="forecast-upload-copy">
                <span className="workspace-eyebrow">ONE CSV UPLOAD LOCATION</span>
                <h2>Sales history is connected to forecasting</h2>
                <p>Upload or replace your sales dataset using the single <strong>Import CSV</strong> button in Product Inventory. SmartStock detects the CSV format automatically: inventory files update stock records, while sales files replace the forecasting history.</p>
                <div className="forecast-file-status">
                  <span className="forecast-file-icon">▤</span>
                  <span>{salesHistory.length > 0 ? (salesImportFile || "Sales history imported") : "No sales history imported yet"}</span>
                  {salesHistory.length > 0 && <b>✓</b>}
                </div>
              </div>
              {salesImportNotice && <p className="sales-import-notice" role="status">{salesImportNotice}</p>}
              {salesHistory.length > 0 && <div className="forecast-import-success"><b>✓</b> Imported {salesHistory.length.toLocaleString()} daily sales records for {new Set(salesHistory.map(record => record.productId)).size} products across {new Set(salesHistory.map(record => record.storeId)).size} stores. Sales history powers forecasting; it does not represent on-hand stock.</div>}
            </div>

            <div className="forecast-kpi-grid">
              <article className="forecast-kpi forecast-kpi-cyan"><span className="forecast-kpi-icon">▤</span><div><small>Sales Records</small><strong>{salesHistory.length.toLocaleString()}</strong><span>Imported daily observations</span></div></article>
              <article className="forecast-kpi forecast-kpi-purple"><span className="forecast-kpi-icon">◇</span><div><small>Products</small><strong>{new Set(salesHistory.map(record => record.productId)).size}</strong><span>Unique item IDs</span></div></article>
              <article className="forecast-kpi forecast-kpi-green"><span className="forecast-kpi-icon">▦</span><div><small>Stores</small><strong>{new Set(salesHistory.map(record => record.storeId)).size}</strong><span>Unique store IDs</span></div></article>
              <article className="forecast-kpi forecast-kpi-pink"><span className="forecast-kpi-icon">▣</span><div><small>Latest Sales Date</small><strong>{latestSalesDate || "—"}</strong><span>End of imported history</span></div></article>
            </div>

            <EventDemandPlanner
              salesForecastRows={salesForecastRows}
              salesHistory={salesHistory}
              analyticsLatestDate={analyticsLatestDate}
            />

            <section className="forecast-slow-sales-planner" aria-label="Slow sales notifications and discount suggestions">
              <div className="forecast-event-intro"><span className="workspace-eyebrow">SALES PERFORMANCE ALERTS</span><h2>Slow sales &amp; discount opportunities</h2><p>SmartStock compares each matched product's latest 28 days with the previous 28 days and flags meaningful drops in demand.</p></div>
              {slowSalesRecommendations.length ? <div className="forecast-slow-sales-list">{slowSalesRecommendations.map(item => <article key={item.id}>
                <div className="forecast-slow-sales-icon">!</div>
                <div className="forecast-slow-sales-main"><strong>{item.name}</strong><small>{item.sku} · {item.quantity} units in stock · {item.previousUnits.toLocaleString()} sold before vs {item.recentUnits.toLocaleString()} recently</small><p>{item.reason}</p></div>
                <div className="forecast-slow-sales-action"><b>{item.discountSuggestion}</b><span>Review a promotion</span></div>
              </article>)}</div> : <p className="analytics-empty">No significant sales drops detected. SmartStock needs at least 56 days of matched sales history to compare periods.</p>}
              <p className="forecast-event-disclaimer">These are in-app alerts and suggested discount ranges—not automatic notifications to customers or automatic price changes. Check profit margin, seasonality and upcoming events before applying a discount.</p>
            </section>

            <section className="forecast-action-planner" aria-label="Slow-moving inventory recommendations">
              <div className="forecast-event-intro"><span className="workspace-eyebrow">BUYING DECISIONS</span><h2>Products to pause or downsize</h2><p>Recommendations compare matched inventory SKUs with sales from the latest 28 days.</p></div>
              {inventoryActionCandidates.length ? <div className="forecast-action-list">{inventoryActionCandidates.map(item=><article key={item.id}><div><strong>{item.name}</strong><small>{item.sku} · {item.quantity} units on hand · {item.recentUnits.toLocaleString()} sold in 28 days</small><p>{item.reason}</p></div><span className={item.action === "Pause repurchase" ? "pause" : "downsize"}>{item.action}</span></article>)}</div> : <p className="analytics-empty">No matched products currently meet the pause or downsize rules. Import sales history and match its product IDs to inventory SKUs or names.</p>}
              <p className="forecast-event-disclaimer">These are review suggestions, not automatic purchase changes. “Pause repurchase” means zero matched sales in 28 days; “Downsize” means estimated stock cover is at least 56 days. Check seasonality and upcoming events before acting.</p>
            </section>

            {salesHistory.length > 0 && <div className="forecast-analysis-grid">
              <article className="forecast-chart-card">
                <div className="forecast-card-heading"><div><span className="forecast-section-icon">⌁</span><div><h3>Sales Trend (All Products)</h3><p>Total daily units sold</p></div></div><span className="forecast-chart-total">{salesTrend.total.toLocaleString()} units</span></div>
                {salesTrend.points ? <div className="forecast-chart">
                  <div className="forecast-y-labels"><span>{Math.round(salesTrend.max).toLocaleString()}</span><span>{Math.round(salesTrend.max*.66).toLocaleString()}</span><span>{Math.round(salesTrend.max*.33).toLocaleString()}</span><span>0</span></div>
                  <svg
                    viewBox="0 0 1000 140"
                    preserveAspectRatio="none"
                    role="img"
                    aria-label="Daily sales trend across all products"
                    onPointerMove={event => {
                      const svg = event.currentTarget;
                      const bounds = svg.getBoundingClientRect();
                      const points = salesTrend.chartPoints;
                      if (!bounds.width || !points?.length) return;
                      const chartX = Math.max(0, Math.min(1000, ((event.clientX - bounds.left) / bounds.width) * 1000));
                      let nearest = points[0];
                      let distance = Infinity;
                      for (let index = 0; index < points.length; index += 1) {
                        const nextDistance = Math.abs(points[index].x - chartX);
                        if (nextDistance < distance) {
                          distance = nextDistance;
                          nearest = points[index];
                        }
                      }
                      if (salesHoverFrameRef.current) cancelAnimationFrame(salesHoverFrameRef.current);
                      salesHoverFrameRef.current = requestAnimationFrame(() => {
                        const tooltipX = Math.max(8, Math.min(782, nearest.x - 110));
                        const tooltipY = Math.max(5, nearest.y - 53);
                        salesHoverOverlayRef.current?.setAttribute("opacity", "1");
                        salesHoverCrosshairRef.current?.setAttribute("x1", String(nearest.x));
                        salesHoverCrosshairRef.current?.setAttribute("x2", String(nearest.x));
                        salesHoverDotRef.current?.setAttribute("cx", String(nearest.x));
                        salesHoverDotRef.current?.setAttribute("cy", String(nearest.y));
                        salesHoverTooltipRectRef.current?.setAttribute("x", String(tooltipX));
                        salesHoverTooltipRectRef.current?.setAttribute("y", String(tooltipY));
                        salesHoverDateTextRef.current?.setAttribute("x", String(tooltipX + 12));
                        salesHoverDateTextRef.current?.setAttribute("y", String(tooltipY + 16));
                        salesHoverDateTextRef.current?.replaceChildren(document.createTextNode(nearest.date));
                        salesHoverValueTextRef.current?.setAttribute("x", String(tooltipX + 12));
                        salesHoverValueTextRef.current?.setAttribute("y", String(tooltipY + 32));
                        salesHoverValueTextRef.current?.replaceChildren(document.createTextNode(`${nearest.units.toLocaleString()} units sold`));
                      });
                    }}
                    onPointerLeave={() => {
                      if (salesHoverFrameRef.current) cancelAnimationFrame(salesHoverFrameRef.current);
                      salesHoverOverlayRef.current?.setAttribute("opacity", "0");
                    }}
                    onFocus={() => {
                      const first = salesTrend.chartPoints?.[0];
                      if (!first) return;
                      const tooltipX = Math.max(8, Math.min(782, first.x - 110));
                      const tooltipY = Math.max(5, first.y - 53);
                      salesHoverOverlayRef.current?.setAttribute("opacity", "1");
                      salesHoverCrosshairRef.current?.setAttribute("x1", String(first.x));
                      salesHoverCrosshairRef.current?.setAttribute("x2", String(first.x));
                      salesHoverDotRef.current?.setAttribute("cx", String(first.x));
                      salesHoverDotRef.current?.setAttribute("cy", String(first.y));
                      salesHoverTooltipRectRef.current?.setAttribute("x", String(tooltipX));
                      salesHoverTooltipRectRef.current?.setAttribute("y", String(tooltipY));
                      salesHoverDateTextRef.current?.setAttribute("x", String(tooltipX + 12));
                      salesHoverDateTextRef.current?.setAttribute("y", String(tooltipY + 16));
                      salesHoverDateTextRef.current?.replaceChildren(document.createTextNode(first.date));
                      salesHoverValueTextRef.current?.setAttribute("x", String(tooltipX + 12));
                      salesHoverValueTextRef.current?.setAttribute("y", String(tooltipY + 32));
                      salesHoverValueTextRef.current?.replaceChildren(document.createTextNode(`${first.units.toLocaleString()} units sold`));
                    }}
                    tabIndex="0"
                  >
                    {[15,50,85,120].map(y => <line key={y} x1="0" y1={y} x2="1000" y2={y} className="forecast-grid-line" />)}
                    <polygon points={`0,140 ${salesTrend.points} 1000,140`} className="forecast-chart-area" />
                    <polyline points={salesTrend.points} className="forecast-chart-line" pathLength="1" />
                    <g ref={salesHoverOverlayRef} className="forecast-chart-tooltip" pointerEvents="none" opacity="0">
                      <line ref={salesHoverCrosshairRef} x1="0" y1="8" x2="0" y2="140" className="forecast-chart-crosshair" />
                      <circle ref={salesHoverDotRef} cx="0" cy="0" r="5" className="forecast-chart-active-dot" />
                      <rect ref={salesHoverTooltipRectRef} x="8" y="5" width="210" height="42" rx="8" fill="#061b2b" stroke="#00d7e9" strokeWidth="1.5" />
                      <text ref={salesHoverDateTextRef} x="20" y="21" fill="#9bb3c7" fontSize="11"></text>
                      <text ref={salesHoverValueTextRef} x="20" y="37" fill="#ffffff" fontSize="13" fontWeight="700"></text>
                    </g>
                  </svg>
                  <div className="forecast-x-labels">{salesTrend.labels.map(label => <span key={label}>{label}</span>)}</div>
                </div> : <p className="forecast-empty-chart">No valid dated sales observations are available to draw the trend.</p>}
              </article>
              <article className="forecast-insights-card">
                <div className="forecast-card-heading"><div><span className="forecast-section-icon">◎</span><div><h3>Forecast Insights</h3><p>What your sales history contains</p></div></div></div>
                <ul>
                  <li><b>▥</b><span>{new Set(salesHistory.map(record => record.productId)).size} products analysed</span></li>
                  <li><b>▦</b><span>{new Set(salesHistory.map(record => record.storeId)).size} stores in sales history</span></li>
                  <li><b>↗</b><span>Next 7-day and 28-day demand forecasts are available</span></li>
                </ul>
                <div className="forecast-insight-foot">Based on the latest 28 calendar days of imported sales.</div>
              </article>
            </div>}

            <div className="forecast-demand-heading">
              <div><span className="forecast-section-icon">▱</span><h2>ML Demand Forecast</h2></div>
              {latestSalesDate && <span className="forecast-date-note">ⓘ Based on average daily sales over the latest 28 calendar days ending {latestSalesDate}</span>}
            </div>
            <p className="workspace-forecast-disclaimer">A Ridge Regression model is trained on the imported sales-history features (lags, rolling averages, price, weekday, month and weekend). Future demand is generated recursively for each item-store series; current stock is shown separately and is never used as sales data.</p>
            {salesForecastRows.length ? <div className="forecast-table-shell"><div className="csv-review-table-wrap"><table className="csv-review-table forecast-demand-table"><thead><tr><th>Product ID</th><th>Stores</th><th>Units Sold · 28d</th><th>Avg / Day</th><th>Forecast · 7d</th><th>Forecast · 14d</th><th>Forecast · 28d</th><th>Current Stock</th><th>Indicative Gap · 14d</th></tr></thead><tbody>{salesForecastRows.map(row => {
              const matchingStock = inventoryItems.filter(item => item.stockQuantityKnown !== false && item.quantity != null && (String(item.sku || "").toLowerCase() === row.productId.toLowerCase() || String(item.name || "").toLowerCase() === row.productId.toLowerCase())).reduce((sum,item)=>sum+Number(item.quantity||0),0);
              const hasStock = inventoryItems.some(item => item.stockQuantityKnown !== false && item.quantity != null && (String(item.sku || "").toLowerCase() === row.productId.toLowerCase() || String(item.name || "").toLowerCase() === row.productId.toLowerCase()));
              return <tr key={row.productId}><td><strong>{row.productId}</strong></td><td>{row.stores.size}</td><td>{row.units28.toLocaleString()}</td><td>{row.averageDaily.toLocaleString(undefined,{minimumFractionDigits:1,maximumFractionDigits:1})}</td><td><b className="forecast-value forecast-value-cyan">{row.forecast7.toLocaleString(undefined,{minimumFractionDigits:1,maximumFractionDigits:1})}</b></td><td><b className="forecast-value forecast-value-cyan">{row.forecast14.toLocaleString(undefined,{minimumFractionDigits:1,maximumFractionDigits:1})}</b></td><td><b className="forecast-value forecast-value-purple">{row.forecast28.toLocaleString(undefined,{minimumFractionDigits:1,maximumFractionDigits:1})}</b></td><td><span className="forecast-stock-tag">{hasStock ? matchingStock.toLocaleString() : "Not linked"}</span></td><td>{hasStock ? Math.max(0, Math.ceil(row.forecast14 - matchingStock)).toLocaleString() : <span className="forecast-link-hint">Link SKU to item ID</span>}</td></tr>;
            })}</tbody></table></div></div> : <div className="workspace-all-clear forecast-empty-state">No sales history loaded yet. Import a sales-history CSV with product IDs, store IDs, dates, sales quantities and demand features to generate forecasts. Inventory CSV uploads are handled separately.</div>}
            {lowStockItems.length ? <div className="workspace-restock-row"><div><strong>Inventory alerts</strong><small>{lowStockItems.length} products are at or below their reorder threshold</small></div><span>These alerts use actual inventory quantities, not sales history.</span></div> : <p className="workspace-all-clear">✓ No inventory items are currently below their reorder threshold.</p>}
          </section>
          {selectedProduct && <div className="workspace-detail-backdrop" role="presentation" onClick={() => setSelectedProductId(null)}><aside className="workspace-product-detail" role="dialog" aria-modal="true" aria-labelledby="workspace-detail-title" onClick={(event) => event.stopPropagation()}>
            <div className="workspace-detail-header"><div><span className="workspace-eyebrow">PRODUCT RECORD</span><h2 id="workspace-detail-title">Product details</h2></div><button type="button" className="workspace-icon-button" onClick={() => setSelectedProductId(null)} aria-label="Close product details">×</button></div>
            <div className="workspace-detail-product">{selectedProduct.imageUrl ? <img className="workspace-detail-product-image" src={selectedProduct.imageUrl} alt={selectedProduct.name} /> : <span className="workspace-detail-avatar">📦</span>}<div><h3>{selectedProduct.name}</h3><p>{selectedProduct.sku}</p><span className={`workspace-status ${Number(selectedProduct.quantity) === 0 ? "out" : Number(selectedProduct.quantity) <= Number(selectedProduct.reorderAt) ? "low" : "healthy"}`}><i />{Number(selectedProduct.quantity) === 0 ? "Out of stock" : Number(selectedProduct.quantity) <= Number(selectedProduct.reorderAt) ? "Low stock" : "Healthy"}</span></div></div>
            <div className="workspace-detail-stats"><div><span>On hand</span><strong>{Number(selectedProduct.quantity).toLocaleString()}</strong></div><div><span>Reorder at</span><strong>{Number(selectedProduct.reorderAt).toLocaleString()}</strong></div><div><span>Unit cost</span><strong>{money(selectedProduct.unitCost)}</strong></div><div><span>Stock value</span><strong>{money(Number(selectedProduct.quantity) * Number(selectedProduct.unitCost || 0))}</strong></div></div>
            <dl className="workspace-detail-fields"><div><dt>Category</dt><dd>{selectedProduct.category || "General"}</dd></div><div><dt>Supplier</dt><dd>{selectedProduct.supplier || "Not set"}</dd></div><div><dt>Storage location</dt><dd>{selectedProduct.location || "Not set"}</dd></div><div className="description"><dt>Notes</dt><dd>{selectedProduct.description || "No product notes added yet."}</dd></div></dl>
            <div className="inventory-stock-history"><h3>Stock movement history</h3>{(Array.isArray(selectedProduct.stockHistory) ? selectedProduct.stockHistory : []).length ? <ul>{[...(selectedProduct.stockHistory || [])].slice().reverse().slice(0,12).map(move => <li key={move.id}><span><strong>{move.type}</strong><small>{move.reason || "Stock update"} · {new Date(move.at).toLocaleString()}</small></span><b>{move.delta > 0 ? "+" : ""}{move.delta} · {move.from} → {move.to}</b></li>)}</ul> : <p>No stock movements recorded yet. Adjust stock or edit the quantity to start a history.</p>}</div>
            <div className="workspace-detail-actions"><button type="button" className="workspace-cancel-button" onClick={() => setSelectedProductId(null)}>Close</button><button type="button" className="workspace-add-button" onClick={() => { setSelectedProductId(null); openEditProduct(selectedProduct); }}>Edit product</button></div>
          </aside></div>}
          <section style={{display:workspaceSection === "activity" ? "" : "none"}} className="workspace-panel workspace-activity-panel" id="workspace-activity"><div className="workspace-panel-heading"><div><span className="workspace-eyebrow">AUDIT TRAIL</span><h2>Recent activity</h2><p>Audit trail of product edits, stock movements, imports, exports, and removals during this session.</p></div><span className="workspace-count">{activityLog.length} events</span></div><div className="workspace-activity-list">{activityLog.length ? activityLog.slice(0, 8).map(entry => <article key={entry.id}><span className="workspace-activity-icon">↻</span><div><strong>{entry.message}</strong><p>{entry.detail}</p><small>{new Date(entry.at).toLocaleString()}</small></div></article>) : <div className="workspace-activity-empty"><span className="workspace-activity-icon">✓</span><div><strong>No activity yet</strong><p>Add or edit a product, adjust stock, import/export a CSV, or remove an item. Each action will be recorded here with its time and details.</p></div></div>}</div></section>
          <section style={{display:workspaceSection === "alerts" ? "" : "none"}} className="workspace-alert-panel" id="workspace-alerts"><div className="workspace-alert-heading"><span>⚑</span><div><h2>Needs attention</h2><p>Products where current stock may not cover the next 14 days of forecast demand. Unlinked products use their reorder threshold.</p></div></div>{lowStockItems.length ? <div className="workspace-alert-list">{lowStockItems.map((item) => <div key={item.id}><span className="workspace-alert-dot" /><span><strong>{item.name}</strong><small>{item.quantity} in stock · {item.forecast14 != null ? `14-day forecast ${item.forecast14.toLocaleString(undefined,{maximumFractionDigits:1})}` : `reorder threshold ${item.reorderAt}`}</small></span><b>{item.indicativeGap14.toLocaleString()} units short</b></div>)}</div> : <p className="workspace-all-clear">✓ No low-stock products in this workspace right now.</p>}</section>
          <footer className="workspace-footer"><span>SmartStock © 2026</span><span>Starter workspace · example data</span></footer>
        </main>
        </div>
      </div>
    );
  }


  // PHONE ENROLLMENT: collect a phone number to set up multi-factor authentication.
  // PHONE ENROLLMENT

  // ==================================================



  if (screen === "enroll-phone") {

    return (

      <div className={`login-page ${theme}`}>

        <button
          type="button"
          className={`theme-switch theme-switch--floating ${theme === "dark" ? "is-dark" : ""}`}
          onClick={() =>
            setTheme(theme === "light" ? "dark" : "light")
          }
          aria-label={`Switch to ${theme === "light" ? "dark" : "light"} mode`}
          title={`Switch to ${theme === "light" ? "dark" : "light"} mode`}
        >
          <span className="theme-icon sun-icon">☀</span>
          <span className="theme-track">
            <span className="theme-thumb">{theme === "light" ? "☀" : "☾"}</span>
          </span>
          <span className="theme-icon moon-icon">☾</span>
        </button>



        <div className="login-card">



          <div className="logo">

            📱

          </div>



          <h1>

            Secure Your Account

          </h1>



          <p className="subtitle">

            Enable two-step verification

          </p>



          <h2>

            Add Phone Number

          </h2>



          <p className="form-description">

            Enter your Firebase test phone number.

            It will be used as your second

            authentication factor.

          </p>



          <div className="input-group">



            <label>

              Test Phone Number

            </label>



            <input

              type="tel"

              placeholder="+1 650-555-3434"

              value={phoneNumber}

              onChange={(e) =>

                setPhoneNumber(

                  e.target.value

                )

              }

            />



          </div>



          {error && (

            <div className="error-message">

              {error}

            </div>

          )}



          {message && (

            <div className="success-message">

              {message}

            </div>

          )}



          <button

            className="main-button"

            onClick={

              sendEnrollmentCode

            }

            disabled={loading}

          >

            {loading

              ? "Sending..."

              : "Send Verification Code"}

          </button>



          <div

            id="recaptcha-enroll-container"

            className="recaptcha-container"

          ></div>



          <button

            className="switch-button cancel-button"

            onClick={handleLogout}

          >

            Cancel

          </button>



        </div>



      </div>

    );

  }



  // ==================================================

  // VERIFY PHONE: validate the one-time code sent to the phone.
  // VERIFY PHONE

  // ==================================================



  if (screen === "verify-phone") {

    return (

      <div className={`login-page ${theme}`}>

        <button
          type="button"
          className={`theme-switch theme-switch--floating ${theme === "dark" ? "is-dark" : ""}`}
          onClick={() =>
            setTheme(theme === "light" ? "dark" : "light")
          }
          aria-label={`Switch to ${theme === "light" ? "dark" : "light"} mode`}
          title={`Switch to ${theme === "light" ? "dark" : "light"} mode`}
        >
          <span className="theme-icon sun-icon">☀</span>
          <span className="theme-track">
            <span className="theme-thumb">{theme === "light" ? "☀" : "☾"}</span>
          </span>
          <span className="theme-icon moon-icon">☾</span>
        </button>



        <div className="login-card">



          <div className="logo">

            🔢

          </div>



          <h1>

            Verify Phone

          </h1>



          <p className="subtitle">

            Two-step verification

          </p>



          <p className="form-description">

            Enter the verification code configured

            for your Firebase test phone number.

          </p>



          <form

            onSubmit={

              completeEnrollment

            }

          >



            <div className="input-group">



              <label>

                Verification Code

              </label>



              <input

                type="text"

                inputMode="numeric"

                maxLength="6"

                placeholder="Enter 6-digit code"

                value={verificationCode}

                onChange={(e) =>

                  setVerificationCode(

                    e.target.value

                  )

                }

                required

              />



            </div>



            {error && (

              <div className="error-message">

                {error}

              </div>

            )}



            {message && (

              <div className="success-message">

                {message}

              </div>

            )}



            <button

              type="submit"

              className="main-button"

              disabled={loading}

            >

              {loading

                ? "Verifying..."

                : "Verify & Enable 2FA"}

            </button>



          </form>



        </div>



      </div>

    );

  }



  // ==================================================

  // MFA LOGIN

  // ==================================================



  if (screen === "mfa-login") {

    return (

      <div className={`login-page ${theme}`}>

        <button
          type="button"
          className={`theme-switch theme-switch--floating ${theme === "dark" ? "is-dark" : ""}`}
          onClick={() =>
            setTheme(theme === "light" ? "dark" : "light")
          }
          aria-label={`Switch to ${theme === "light" ? "dark" : "light"} mode`}
          title={`Switch to ${theme === "light" ? "dark" : "light"} mode`}
        >
          <span className="theme-icon sun-icon">☀</span>
          <span className="theme-track">
            <span className="theme-thumb">{theme === "light" ? "☀" : "☾"}</span>
          </span>
          <span className="theme-icon moon-icon">☾</span>
        </button>



        <div className="login-card">



          <div className="logo">

            🔐

          </div>



          <h1>

            Two-Step Verification

          </h1>



          <p className="subtitle">

            SmartStock Security

          </p>



          <p className="form-description">

            Your email and password are correct.

            <br />

            Now verify your phone.

          </p>



          {!verificationId && (

            <>

              {error && (

                <div className="error-message">

                  {error}

                </div>

              )}



              <button

                className="main-button"

                onClick={

                  sendMfaLoginCode

                }

                disabled={loading}

              >

                {loading

                  ? "Preparing..."

                  : "Send Verification Code"}

              </button>

            </>

          )}



          {verificationId && (

            <form

              onSubmit={

                completeMfaLogin

              }

            >



              <div className="input-group">



                <label>

                  Verification Code

                </label>



                <input

                  type="text"

                  inputMode="numeric"

                  maxLength="6"

                  placeholder="Enter 6-digit code"

                  value={verificationCode}

                  onChange={(e) =>

                    setVerificationCode(

                      e.target.value

                    )

                  }

                  required

                />



              </div>



              {error && (

                <div className="error-message">

                  {error}

                </div>

              )}



              {message && (

                <div className="success-message">

                  {message}

                </div>

              )}



              <button

                type="submit"

                className="main-button"

                disabled={loading}

              >

                {loading

                  ? "Verifying..."

                  : "Verify & Sign In"}

              </button>



            </form>

          )}



          <div

            id="recaptcha-login-container"

            className="recaptcha-container"

          ></div>



        </div>



      </div>

    );

  }



  // ==================================================

  // LOGIN / SIGNUP

  // ==================================================



  return (

    <div className={`login-page ${theme}`}>

        <button
          type="button"
          className={`theme-switch theme-switch--floating ${theme === "dark" ? "is-dark" : ""}`}
          onClick={() =>
            setTheme(theme === "light" ? "dark" : "light")
          }
          aria-label={`Switch to ${theme === "light" ? "dark" : "light"} mode`}
          title={`Switch to ${theme === "light" ? "dark" : "light"} mode`}
        >
          <span className="theme-icon sun-icon">☀</span>
          <span className="theme-track">
            <span className="theme-thumb">{theme === "light" ? "☀" : "☾"}</span>
          </span>
          <span className="theme-icon moon-icon">☾</span>
        </button>



      <div className="login-card">

        <button
          type="button"
          className="back-button"
          onClick={goBack}
          aria-label="Go back to the previous page"
        >
          <span>←</span> Back
        </button>



        {/* LOGO */}



        <div className="logo">

          📦

        </div>



        {/* TITLE */}



        <h1>

          SmartStock

        </h1>



        <p className="subtitle">

          Inventory Intelligence System

        </p>



        {/* FORM TITLE */}



        <h2>

          {isSignup

            ? "Create Account"

            : "Sign In"}

        </h2>



        <p className="form-description">

          {isSignup

            ? "Create your SmartStock account"

            : "Enter your details to sign in to SmartStock"}

        </p>



        {/* FORM */}



        <form

          onSubmit={

            isSignup

              ? handleSignup

              : (e) => {
                  e.preventDefault();
                  if (!email || !password) {
                    setError("Please enter your email and password.");
                    return;
                  }
                  openCaptcha("login");
                }

          }

        >



          {/* EMAIL */}



          <div className="input-group">



            <label htmlFor="email">

              Email Address

            </label>



            <input

              id="email"

              type="email"

              placeholder="Enter your email"

              value={email}

              onChange={(e) =>

                setEmail(e.target.value)

              }

              required

            />



          </div>



          {/* PASSWORD */}



          <div className="input-group">



            <label htmlFor="password">

              Password

            </label>



            <div className="password-wrapper">



              <input

                id="password"

                type={

                  showPassword

                    ? "text"

                    : "password"

                }

                placeholder="Enter your password"

                value={password}

                onChange={(e) =>

                  setPassword(e.target.value)

                }

                required

              />



              <button

                type="button"

                className="password-toggle"

                onClick={() =>

                  setShowPassword(

                    !showPassword

                  )

                }

              >

                {showPassword

                  ? "🙈"

                  : "👁️"}

              </button>



            </div>



          </div>

          {isSignup && (
            <div className="password-requirements">
              <p>Password requirements:</p>
              <div className={password.length >= 6 ? "requirement met" : "requirement"}>
                {password.length >= 6 ? "✓" : "○"} At least 6 characters
              </div>
              <div className={/[A-Z]/.test(password) ? "requirement met" : "requirement"}>
                {/[A-Z]/.test(password) ? "✓" : "○"} At least one capital letter
              </div>
              <div className={/[0-9]/.test(password) ? "requirement met" : "requirement"}>
                {/[0-9]/.test(password) ? "✓" : "○"} At least one number
              </div>
            </div>
          )}

          {!isSignup && (
            <button
              type="button"
              className="forgot-password"
              onClick={handleForgotPassword}
              disabled={loading}
            >
              Forgot Password?
            </button>
          )}



          {/* CONFIRM PASSWORD */}



          {isSignup && (

            <div className="input-group">



              <label htmlFor="confirmPassword">

                Confirm Password

              </label>



              <div className="password-wrapper">



                <input

                  id="confirmPassword"

                  type={

                    showConfirmPassword

                      ? "text"

                      : "password"

                  }

                  placeholder="Confirm your password"

                  value={confirmPassword}

                  onChange={(e) =>

                    setConfirmPassword(

                      e.target.value

                    )

                  }

                  required

                />



                <button

                  type="button"

                  className="password-toggle"

                  onClick={() =>

                    setShowConfirmPassword(

                      !showConfirmPassword

                    )

                  }

                >

                  {showConfirmPassword

                    ? "🙈"

                    : "👁️"}

                </button>



              </div>



            </div>

          )}



          {/* ERROR */}



          {error && (

            <div className="error-message">

              {error}

            </div>

          )}



          {/* MESSAGE */}



          {message && (

            <div className="success-message">

              {message}

            </div>

          )}



          {/* BUTTON */}



          <button

            type="submit"

            className="main-button"

            disabled={loading}

          >

            {loading

              ? "Please wait..."

              : isSignup

              ? "Create Account"

              : "Log In"}

          </button>



        </form>


        {!isSignup && (
          <>
            <div className="social-divider">
              <span>or continue with</span>
            </div>

            <div className="social-buttons">
              <button
                type="button"
                className="social-button google-button"
                onClick={() =>
                  openCaptcha("social:google")
                }
                disabled={loading}
              >
                <span className="social-icon">G</span>
                <span>Sign in with Google</span>
              </button>

              <button
                type="button"
                className="social-button microsoft-button"
                onClick={() =>
                  openCaptcha("social:microsoft")
                }
                disabled={loading}
              >
                <span className="social-icon microsoft-icon">
                  M
                </span>
                <span>Sign in with Microsoft</span>
              </button>

              <button
                type="button"
                className="social-button apple-button"
                onClick={() =>
                  openCaptcha("social:apple")
                }
                disabled={loading}
              >
                <span className="social-icon apple-icon">
                  
                </span>
                <span>Sign in with Apple</span>
              </button>
            </div>
          </>
        )}


        {/* SWITCH */}



        <div className="switch-text">



          {isSignup

            ? "Already have an account?"

            : "Don't have an account?"}



          <button

            type="button"

            className="switch-button"

            onClick={switchMode}

          >

            {isSignup

              ? "Sign In"

              : "Sign Up"}

          </button>



        </div>



        {/* FOOTER */}



        <div className="footer">

          SmartStock © 2026

        </div>



        {showCaptchaModal && (
          <div className="captcha-modal-backdrop" onMouseDown={closeCaptcha}>
            <div
              className="captcha-modal"
              role="dialog"
              aria-modal="true"
              aria-labelledby="captcha-modal-title"
              onMouseDown={(e) => e.stopPropagation()}
            >
              <div className="captcha-modal-header">
                <div>
                  <h3 id="captcha-modal-title">CAPTCHA</h3>
                  <p>This question is for testing whether you are a human visitor and to prevent automated spam submissions.</p>
                </div>
                <button
                  type="button"
                  className="captcha-close"
                  onClick={closeCaptcha}
                  disabled={loading}
                  aria-label="Close CAPTCHA"
                >
                  ×
                </button>
              </div>

              <form onSubmit={handleCaptchaSubmit}>
                <div className="captcha-image" aria-label={`CAPTCHA code ${captchaText}`}>
                  <span>{captchaText}</span>
                  <i></i><i></i><i></i><i></i><i></i>
                </div>

                <label htmlFor="captcha-modal-input">What code is in the image? <span>*</span></label>
                <input
                  id="captcha-modal-input"
                  className="captcha-modal-input"
                  type="text"
                  value={captchaInput}
                  onChange={(e) => setCaptchaInput(e.target.value.toUpperCase())}
                  maxLength={5}
                  autoComplete="off"
                  autoFocus
                />
                <p className="captcha-modal-help">Enter the characters without spaces shown in the image.</p>

                <div className="captcha-modal-actions">
                  <button
                    type="button"
                    className="captcha-new-code"
                    onClick={generateCaptcha}
                    disabled={loading}
                  >
                    ↻ New code
                  </button>
                  <button
                    type="submit"
                    className="captcha-verify-button"
                    disabled={loading}
                  >
                    {loading ? "Checking..." : "Verify"}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

      </div>



    </div>

  );

}



export default App;