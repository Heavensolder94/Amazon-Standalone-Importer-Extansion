(() => {
  'use strict';

  const SELLER_SESSION_COOKIE = 'elyon_seller_session';
  const SELLER_SESSION_HEADER = 'X-Elyon-Seller-Session';
  const SELLER_EXTENSION_ACTION_URL = 'https://elyonsellertool.vercel.app/api/ebay/extension-action';
  const SELLER_HUB_DRAFTS_URL = 'https://www.ebay.de/sh/lst/drafts';
  const DRAFT_TASKS_STORAGE_KEY = 'elyon_amazon_importer_seller_hub_draft_tasks_v1';
  const RECOVERY_CHOICES_STORAGE_KEY = 'elyon_amazon_importer_recovery_choices_v1';
  const RECOVERY_CHOICES_MAX_AGE_MS = 24 * 60 * 60 * 1000;
  const DELETED_TASKS_STORAGE_KEY = 'elyon_amazon_importer_manually_deleted_feed_tasks_v1';
  const SELLER_SESSION_ORIGINS = [
    'https://elyonsellertool.vercel.app/',
    'https://elyon-seller-tool.vercel.app/'
  ];

  async function readSellerSession() {
    if (!globalThis.chrome?.cookies) {
      throw new Error('Chrome-Cookie-Zugriff fehlt. Erweiterung bitte in chrome://extensions neu laden.');
    }

    for (const url of SELLER_SESSION_ORIGINS) {
      const cookie = await chrome.cookies.get({ url, name: SELLER_SESSION_COOKIE }).catch(() => null);
      if (cookie?.value) return cookie.value;
    }

    throw new Error(
      'Keine gültige Seller-Tool-Sitzung gefunden. Öffne das Seller Tool einmal, melde dich an und versuche den eBay-Entwurf danach erneut.'
    );
  }

  function ebayErrorDetails(details) {
    const errors = Array.isArray(details?.errors) ? details.errors : [];
    return errors.slice(0, 3).map((entry) => {
      const base = String(entry?.longMessage || entry?.message || '').trim();
      const errorId = entry?.errorId ? `Fehler ${entry.errorId}` : '';
      const parameters = (Array.isArray(entry?.parameters) ? entry.parameters : [])
        .map((parameter) => String(parameter?.value || '').trim())
        .filter(Boolean)
        .slice(0, 6);
      return [errorId, base, parameters.length ? `(${parameters.join(', ')})` : ''].filter(Boolean).join(' · ');
    }).filter(Boolean).join(' | ');
  }

  function sourceKey(payload) {
    return String(payload?.sourceProductId || payload?.sku || payload?.title || '').trim();
  }

  function recoveryAsin(value) {
    const candidate = String(value || '').trim().toUpperCase();
    const fromSku = candidate.match(/^AMZ-([A-Z0-9]{10})$/);
    if (fromSku) return fromSku[1];
    const fromSource = candidate.match(/^AMAZON:([A-Z0-9]{10})$/);
    if (fromSource) return fromSource[1];
    return /^[A-Z0-9]{10}$/.test(candidate) ? candidate : '';
  }

  function recoveryAsinFromUrl(value) {
    try {
      const url = new URL(String(value || '').trim());
      // Never infer an Amazon product identity from an unrelated website's URL.
      if (!/(^|\.)amazon\.(?:de|com|co\.uk|fr|it|es|nl|pl|se|be)$/i.test(url.hostname)) return '';
      const pathMatch = url.pathname.match(/\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})(?=\/|$)/i);
      const asinValue = pathMatch?.[1] || url.searchParams.get('asin') || url.searchParams.get('ASIN') || '';
      return recoveryAsin(asinValue);
    } catch {
      return '';
    }
  }

  function resolveRecoverySku(payload) {
    // Use only IDs associated with the product currently loaded in this extension.
    // A title, a random search result or an eBay offer number is never an identity.
    const product = typeof state === 'object' && state ? state.product : null;
    const asinField = typeof document !== 'undefined' ? document.getElementById('asin')?.value : '';
    const known = [
      recoveryAsin(payload?.sku),
      recoveryAsin(payload?.sourceProductId),
      recoveryAsin(asinField),
      recoveryAsin(product?.asin),
      recoveryAsinFromUrl(product?.url)
    ].filter(Boolean);
    const distinct = [...new Set(known)];
    if (distinct.length > 1) {
      return { sku: '', error: 'Die Amazon-ASIN ist widersprüchlich (z. B. anderer Artikel oder Variante). Bitte die richtige Amazon-Produktseite erneut einlesen. Kein eBay-Entwurf wurde verändert.' };
    }
    if (!distinct.length) {
      return { sku: '', error: 'Keine gültige Amazon-ASIN gefunden. Bitte die richtige Amazon-Produktseite erneut einlesen oder das ASIN-Feld mit der 10-stelligen Kennung ausfüllen. Es wurde kein Entwurf erstellt.' };
    }
    return { sku: 'AMZ-' + distinct[0], error: '' };
  }

  function readDraftTasks() {
    try {
      const value = JSON.parse(localStorage.getItem(DRAFT_TASKS_STORAGE_KEY) || '{}');
      return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch {
      return {};
    }
  }

  function writeDraftTasks(tasks) {
    try { localStorage.setItem(DRAFT_TASKS_STORAGE_KEY, JSON.stringify(tasks || {})); } catch {}
  }

  // FX_DRAFT only carries the official eleven-column template. Preserve the
  // other already prepared fields with the exact existing task, without
  // treating a configured inventory location as proof of dispatch origin.
  function draftCompletionSnapshot(payload, sku) {
    const asin = recoveryAsin(sku);
    const categoryId = String(payload?.categoryId || '').trim();
    if (!asin || typeof state !== 'object' || recoveryAsin(state?.product?.asin) !== asin || state.designerRunning || recoveryAsin(payload?.sourceProductId) !== asin ||
        recoveryAsin(payload?.sku) !== asin || !/^\d{2,12}$/.test(categoryId)) return null;
    const clean = (value, max = 180) => String(value ?? '').trim().slice(0, max);
    const setup = typeof state === 'object' && state ? state.ebaySetup || {} : {};
    const policy = (id, entries) => {
      const key = clean(id, 100);
      const matches = Array.isArray(entries) ? entries.filter(entry => clean(entry?.id, 100) === key) : [];
      return {id: key, name: key && matches.length === 1 ? clean(matches[0].name) : ''};
    };
    const aspects = payload?.itemSpecifics;
    const itemSpecifics = Object.fromEntries(Object.entries(aspects && typeof aspects === 'object' && !Array.isArray(aspects) ? aspects : {})
      .slice(0, 60).map(([name, raw]) => [
        clean(name, 70), (Array.isArray(raw) ? raw : [raw])
          .filter(value => typeof value === 'string' || typeof value === 'number')
          .map(value => clean(value, 120)).filter(Boolean).slice(0, 30)
      ]).filter(([name, values]) => name && values.length));
    const locationKey = clean(payload.merchantLocationKey, 100);
    const locations = Array.isArray(setup.locations) ? setup.locations.filter(entry => clean(entry?.merchantLocationKey, 100) === locationKey) : [];
    const location = locationKey && locations.length === 1 ? locations[0] : {};
    const completionContact = value => {
      const fields = ['companyName','addressLine1','city','postalCode','country','email','phone','contactUrl'];
      const entry = Object.fromEntries(fields.map(key => [key, clean(value?.[key], 180)]).filter(([,v])=>v));
      // Do not infer the missing GPSR address or contact information.
      return entry.companyName && entry.addressLine1 && entry.city && entry.postalCode &&
        /^[A-Z]{2}$/.test(entry.country || '') && (entry.email || entry.phone || entry.contactUrl) ? entry : null;
    };
    return {
      sku, categoryId, categoryName: clean(payload.categoryName), capturedAt: Date.now(),
      itemSpecifics,
      manufacturer: completionContact(payload.manufacturer),
      responsiblePerson: completionContact(payload.responsiblePerson),
      policies: {
        fulfillment: policy(payload.fulfillmentPolicyId, setup.fulfillmentPolicies),
        payment: policy(payload.paymentPolicyId, setup.paymentPolicies),
        return: policy(payload.returnPolicyId, setup.returnPolicies)
      },
      location: {
        merchantLocationKey: locationKey, city: clean(location.city, 64),
        postalCode: clean(location.postalCode, 20), country: clean(location.country, 2),
        dispatchVerified: false
      }
    };
  }

  function rememberDraftTask(payload, body) {
    const key = sourceKey(payload);
    const taskId = String(body?.taskId || '').trim();
    if (!key || !taskId) return;
    const sku = String(body?.sku || payload?.sku || '').trim();
    const identities = [payload?.sku, payload?.sourceProductId, sku].map(recoveryAsin).filter(Boolean);
    if (new Set(identities).size > 1) return;
    const tasks = readDraftTasks();
    const previous = tasks[key];
    const completion = draftCompletionSnapshot(payload, sku) || (previous?.taskId === taskId && previous?.sku === sku && previous.completion?.sku === sku
      ? previous.completion : null);
    tasks[key] = {
      taskId,
      sku,
      feedType: String(body?.feedType || '').trim(),
      savedAt: Date.now(),
      ...(completion ? {completion} : {})
    };
    writeDraftTasks(tasks);
  }

  function forgetDraftTask(payload) {
    const key = sourceKey(payload);
    if (!key) return;
    const tasks = readDraftTasks();
    if (!(key in tasks)) return;
    delete tasks[key];
    writeDraftTasks(tasks);
  }

  function savedDraftTask(payload) {
    const key = sourceKey(payload);
    return key ? readDraftTasks()[key] || null : null;
  }


  // Kept only in this popup session. Server candidates are read from the
  // authenticated eBay account; local entries are never trusted as proof.
  let recoveryCandidates = [];

  function readDeletedTaskIds() {
    try {
      const items = JSON.parse(localStorage.getItem(DELETED_TASKS_STORAGE_KEY) || '[]');
      if (!Array.isArray(items)) return new Set();
      const now = Date.now();
      return new Set(items.filter(entry => entry && Number(entry.savedAt) > now - 30 * 24 * 60 * 60 * 1000)
        .map(entry => String(entry.taskId || '')).filter(Boolean));
    } catch { return new Set(); }
  }

  function rememberDeletedTasks(taskIds) {
    try {
      const now = Date.now();
      const previous = JSON.parse(localStorage.getItem(DELETED_TASKS_STORAGE_KEY) || '[]');
      const current = Array.isArray(previous) ? previous.filter(item =>
        item && Number(item.savedAt) > now - 30 * 24 * 60 * 60 * 1000) : [];
      const map = new Map(current.filter(entry => entry.taskId).map(entry => [String(entry.taskId), entry]));
      for (const taskId of taskIds) {
        const id = String(taskId || '').trim();
        if (id) map.set(id, { taskId: id, savedAt: now });
      }
      localStorage.setItem(DELETED_TASKS_STORAGE_KEY, JSON.stringify([...map.values()].slice(-100)));
    } catch {}
  }

  function forgetDeletedDraftLocalCache(sku) {
    const target = String(sku || '').toUpperCase();
    const tasks = readDraftTasks();
    for (const [key, entry] of Object.entries(tasks)) {
      if (String(entry?.sku || '').toUpperCase() === target) delete tasks[key];
    }
    writeDraftTasks(tasks);
  }

  function recoveryChoicesFromLocalTasks() {
    const removed = readDeletedTaskIds();
    return Object.values(readDraftTasks())
      .filter((entry) => !removed.has(String(entry?.taskId || '')))
      .filter((entry) => entry && /^[A-Za-z0-9_-]{3,220}$/.test(String(entry.taskId || ''))
        && /^AMZ-[A-Z0-9]{10}$/.test(String(entry.sku || '').toUpperCase()))
      .map((entry) => ({
        taskId: String(entry.taskId).trim(),
        sku: String(entry.sku).toUpperCase(),
        title: 'Gespeicherter Amazon-Entwurf',
        feedType: String(entry.feedType || '').toUpperCase(),
      }));
  }

  function selectedRecoveryChoice() {
    const selector = document.getElementById('elyonRecoveryDraftChoice');
    const value = String(selector?.value || '');
    if (!/^\d{1,2}$/.test(value)) return null;
    const candidate = recoveryCandidates[Number(value)];
    return candidate && /^AMZ-[A-Z0-9]{10}$/.test(candidate.sku) && candidate.taskId
      ? candidate : null;
  }

  function showRecoveryChoices(candidates, { focus = true, persist = true } = {}) {
    // The picker stays in the top status area, not inside the narrow
    // two-column eBay action grid. It is visible even in a 430px popup.
    const panel = document.getElementById('elyonRecoveryDraftPanel');
    const select = document.getElementById('elyonRecoveryDraftChoice');
    const confirm = document.getElementById('elyonRecoveryDraftConfirm');
    const cleanup = document.getElementById('elyonRecoveryDraftDeleteInElyon');
    if (!panel || !select || !confirm) {
      setStatus('Die Entwurfsauswahl ist im aktuellen Erweiterungs-Popup nicht vorhanden. Bitte Chrome-Erweiterung aktualisieren und neu laden.', 'err');
      return false;
    }
    const seen = new Set();
    const deletedTasks = readDeletedTaskIds();
    recoveryCandidates = (Array.isArray(candidates) ? candidates : [])
      .filter(item => !deletedTasks.has(String(item?.taskId || '')))
      .filter(item => item && /^AMZ-[A-Z0-9]{10}$/.test(String(item.sku || '').toUpperCase())
        && /^[A-Za-z0-9_-]{3,220}$/.test(String(item.taskId || '')))
      .map(item => ({
        sku: String(item.sku).toUpperCase(),
        taskId: String(item.taskId).trim(),
        title: String(item.title || 'Amazon-Entwurf').slice(0, 100),
      })).filter(item => {
        const key = item.sku + ':' + item.taskId;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }).slice(0, 12);
    if (!recoveryCandidates.length) return false;
    select.replaceChildren();
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = 'Bitte Entwurf auswählen …';
    select.appendChild(placeholder);
    recoveryCandidates.forEach((item, index) => {
      const option = document.createElement('option');
      option.value = String(index);
      option.textContent = item.title + ' · ' + item.sku;
      select.appendChild(option);
    });
    select.value = '';
    confirm.disabled = true;
    if (cleanup) cleanup.disabled = true;
    panel.classList.remove('hidden');
    if (persist) {
      try {
        localStorage.setItem(RECOVERY_CHOICES_STORAGE_KEY,
          JSON.stringify({ savedAt: Date.now(), candidates: recoveryCandidates }));
      } catch {}
    }
    if (focus) {
      try { panel.scrollIntoView?.({ block: 'start', behavior: 'instant' }); } catch {}
    }
    return true;
  }

  function restoreRecoveryChoices() {
    try {
      const entry = JSON.parse(localStorage.getItem(RECOVERY_CHOICES_STORAGE_KEY) || 'null');
      if (!entry || !Number.isFinite(entry.savedAt) ||
          Date.now() - entry.savedAt > RECOVERY_CHOICES_MAX_AGE_MS) return;
      if (Array.isArray(entry.candidates)) {
        showRecoveryChoices(entry.candidates, { focus: false, persist: false });
      }
    } catch {}
  }

  function clearRecoveryChoices() {
    recoveryCandidates = [];
    try { localStorage.removeItem(RECOVERY_CHOICES_STORAGE_KEY); } catch {}
    const panel = document.getElementById('elyonRecoveryDraftPanel');
    if (panel) panel.classList.add('hidden');
  }

  async function recoverSelectedTask(session, payload, candidate) {
    // Verify the selected task and its original uploaded CSV/SKU at eBay.
    // Never creates or uploads another Draft.
    const response = await requestSellerAction(session, 'recover-draft',
      feedTaskLookup(payload, candidate.taskId, candidate.sku));
    if (!response.ok || response.body?.ok !== true) {
      setStatus(response.body?.message || 'Dieser Entwurf konnte nicht sicher zugeordnet werden. Kein neuer Entwurf erstellt.', 'warn');
      return;
    }
    rememberDraftTask(payload, response.body);
    clearRecoveryChoices();
    setStatus(statusTextFromTask(response.body), draftSyncTone(response.body));
  }


  async function markSelectedFeedManuallyDeleted(event) {
    event?.preventDefault?.();
    event?.stopImmediatePropagation?.();
    const selected = selectedRecoveryChoice();
    if (!selected) {
      setStatus('Bitte zuerst den bei eBay gelöschten Artikel im gelben Auswahlfeld markieren.', 'warn');
      return;
    }
    const previewPayload = { sku: selected.sku, environment: 'production' };
    const cleanupButton = document.getElementById('elyonRecoveryDraftDeleteInElyon');
    if (cleanupButton) cleanupButton.disabled = true;
    try {
      const session = await readSellerSession();
      const preview = await requestSellerAction(session, 'preview-deleted-feed', previewPayload);
      const record = preview.body?.record;
      if (!preview.ok || !preview.body?.ok || !record) {
        setStatus(preview.body?.message ||
          'Keine eindeutige ELYON-Zuordnung für diesen Artikel gefunden. Es wurde nichts geändert.', 'warn');
        return;
      }
      if (String(record.sku || '').toUpperCase() !== selected.sku ||
          !String(record.externalTaskId || '').trim() || record.state !== 'draft') {
        setStatus('Die gespeicherte ELYON-Zuordnung stimmt nicht mit dem ausgewählten Amazon-Artikel überein. Keine Änderung.', 'warn');
        return;
      }
      // The recovered eBay task history can differ from ELYON's active task.
      // Show BOTH identities to the user and only update the ELYON one.
      const question = [
        'Wurde dieser eBay-Entwurf wirklich im Seller Hub gelöscht?',
        '',
        'Ausgewählter Artikel: ' + selected.title,
        'SKU: ' + selected.sku,
        'ELYON-Datensatz: ' + (record.title || 'Ohne Titel'),
        'ELYON-Task-ID: ' + record.externalTaskId,
        selected.taskId !== record.externalTaskId
          ? 'Hinweis: Die ausgewählte eBay-Task weicht von der ELYON-Task ab.' : '',
        '',
        'Nur dieser konkrete ELYON-Feed-Entwurf wird als ENTFERNT markiert.',
        'Es wird nichts bei eBay gelöscht, neu erstellt oder veröffentlicht.',
        'Die Historie und alle anderen Artikel bleiben bestehen.',
      ].filter(Boolean).join('\n');
      if (typeof window?.confirm !== 'function' || window.confirm(question) !== true) {
        setStatus('Bereinigung abgebrochen. Keine Daten geändert.', 'warn');
        return;
      }
      const result = await requestSellerAction(session, 'mark-deleted-feed', {
        sku: selected.sku,
        externalTaskId: record.externalTaskId,
        environment: 'production',
        confirmation: 'EBAY_DRAFT_ALREADY_DELETED'
      });
      const body = result.body || {};
      if (!result.ok || body.ok !== true || body.state !== 'removed'
          || String(body.sku || '').toUpperCase() !== selected.sku
          || String(body.externalTaskId || '') !== record.externalTaskId) {
        setStatus(body.message || 'Die ELYON-Bereinigung wurde nicht bestätigt. Es wurde kein neuer Entwurf erstellt.', 'warn');
        return;
      }
      // Invalidate only local references to the deleted Feed. Historical
      // eBay tasks may still appear in the API's activity log, so suppress
      // these two precise task IDs locally without hiding new tasks by SKU.
      rememberDeletedTasks([selected.taskId, record.externalTaskId]);
      forgetDeletedDraftLocalCache(selected.sku);
      clearRecoveryChoices();
      setStatus('ELYON bereinigt ✅\nDer bereits bei eBay gelöschte Artikel ' +
        selected.sku + ' ist im ELYON-Register als „entfernt“ gespeichert.\n' +
        'Task-ID und Historie bleiben erhalten. eBay wurde nicht verändert.', 'ok');
    } catch (error) {
      setStatus('ELYON-Bereinigung fehlgeschlagen: ' + String(error?.message || 'unbekannt') +
        '. Es wurde kein neuer Entwurf erstellt.', 'err');
    } finally {
      if (cleanupButton) cleanupButton.disabled = !selectedRecoveryChoice();
    }
  }

  async function requestSellerAction(session, action, payload) {
    const response = await fetch(SELLER_EXTENSION_ACTION_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [SELLER_SESSION_HEADER]: session
      },
      cache: 'no-store',
      body: JSON.stringify({ action, payload: payload || {} })
    });
    const body = await response.json().catch(() => ({}));

    if (response.status === 403 && (body?.error === 'seller_access_denied' || body?.error === 'seller_extension_session_missing')) {
      body.message = body.message || 'Seller-Tool-Sitzung ist abgelaufen. Bitte einmal im Seller Tool neu anmelden.';
    }
    if (!response.ok) {
      const detail = ebayErrorDetails(body?.details);
      if (detail) body.message = `${body.message || 'eBay-Anfrage fehlgeschlagen.'}\n${detail}`;
      else if (!body.message) body.message = `eBay-Anfrage fehlgeschlagen (HTTP ${response.status}).`;
    }

    return { ok: response.ok, status: response.status, body };
  }

  async function directSellerLifecycleAction(action, requestData) {
    const session = await readSellerSession();
    return requestSellerAction(session, action, requestData || {});
  }

  function sellerHubTaskErrorDetails(body) {
    const errors = Array.isArray(body?.errors) ? body.errors : [];
    const details = errors.slice(0, 3).map((entry) => {
      const code = String(entry?.code || '').trim();
      const message = String(entry?.message || entry?.longMessage || entry?.shortMessage || '').trim();
      return [code ? `eBay ${code}` : '', message].filter(Boolean).join(' · ');
    }).filter(Boolean);
    if (details.length) return details.join('\n');

    const message = String(body?.message || '').trim();
    if (message && !/mit Fehlern verarbeitet/i.test(message)) return message;
    const preview = String(body?.resultPreview || '').trim();
    return preview ? preview.slice(0, 900) : '';
  }

  function statusTextFromTask(body) {
    const status = String(body?.status || '').toUpperCase();
    if (body?.feedConfirmed === true || (body?.feedConfirmed == null && body?.draftVisible === true)) {
      const sync = body?.registration?.persisted === true
        ? '\nIm ELYON Seller Tool als Feed-Entwurf registriert (Bestand im Seller Hub separat prüfen).'
        : '\nELYON-Synchronisierung nicht bestätigt. Bitte „Vorhandenen Entwurf abgleichen“ verwenden.';
      const referenceStates = {
        reference_recorded: 'Amazon-Preisreferenz nachweislich in Company OS gespeichert ✅ (noch kein bestätigter Lieferanten-EK).',
        reference_missing: 'Amazon-Preisreferenz nicht übertragen: Auf der Amazon-Produktseite erst den Preis erneut einlesen.',
        invalid_sku: 'Amazon-Preisreferenz nicht übertragen: Amazon-SKU fehlt oder ist ungültig.',
        review_not_found: 'Amazon-Preisreferenz nicht übertragen: Company OS findet keinen eindeutigen bestehenden Produktprüfungsdatensatz.',
        ambiguous: 'Amazon-Preisreferenz nicht übertragen: Mehrere Produktprüfungen passen zu dieser SKU.',
        authentication_failed: 'Amazon-Preisreferenz nicht übertragen: Serververbindung zu Company OS nicht autorisiert.',
        reference_invalid: 'Amazon-Preisreferenz nicht übertragen: Ungültiger Quellpreis.',
        reference_date_invalid: 'Amazon-Preisreferenz nicht übertragen: Datum der Preisbeobachtung ungültig.',
        confirmation_missing: 'Amazon-Preisreferenz nicht bestätigt: Company OS hat den gespeicherten Preis nicht eindeutig zurückgemeldet.',
        connection_invalid: 'Amazon-Preisreferenz nicht übertragen: Company-OS-Adresse ungültig.',
        connection_unavailable: 'Amazon-Preisreferenz nicht übertragen: Company-OS-Serververbindung derzeit nicht verfügbar.',
        update_failed: 'Amazon-Preisreferenz nicht übertragen: Company OS hat den Abgleich abgelehnt.'
      };
      const refState = String(body?.amazonReferenceSync?.state || '');
      const reference = body?.amazonReferenceSync
        ? '\n' + (referenceStates[refState] || 'Amazon-Preisreferenz-Übertragung konnte nicht bestätigt werden.')
        : '\nAmazon-Preisreferenz-Übertragung nicht geprüft (kein Synchronisierungsstatus vorhanden).';
      return 'eBay-Feed erfolgreich verarbeitet. Ob der Entwurf im Seller Hub sichtbar ist, wurde NICHT verifiziert. Bitte Angebote → Entwürfe öffnen und dort prüfen.' + sync + reference;
    }
    if (body?.complete === true && Number(body?.failureCount || 0) === 0) {
      return 'eBay-Feed beendet, aber ein erfolgreicher Eintrag ist nicht bestätigt. Bitte Seller Hub prüfen.';
    }
    if (status === 'COMPLETED_WITH_ERROR' || Number(body?.failureCount || 0) > 0) {
      const base = `eBay hat den Entwurf mit Fehlern verarbeitet. Erfolgreich: ${Number(body?.successCount || 0)} · Fehler: ${Number(body?.failureCount || 0)}.`;
      const details = sellerHubTaskErrorDetails(body);
      return details ? `${base}\n${details}` : base;
    }
    return `eBay-Entwurf wird verarbeitet …${body?.taskId ? `\nTask-ID: ${body.taskId}` : ''}\nDas kann bei eBay einige Minuten dauern.`;
  }

  function draftSyncTone(body) {
    if (body?.registration?.persisted !== true) return 'warn';
    // Persisted ELYON references still do not prove Seller Hub visibility.
    return body?.sellerHubVisibility === 'verified' ? 'ok' : 'warn';
  }

  function feedTaskLookup(payload, taskId, sku) {
    return {
      taskId: String(taskId || '').trim(),
      sku: String(sku || payload?.sku || '').trim(),
      sourceProductId: String(payload?.sourceProductId || '').trim(),
      title: String(payload?.title || '').trim(),
      price: Number(payload?.price || 0),
      amazonReferencePrice: Number(payload?.amazonReferencePrice || 0) > 0 ? Number(payload.amazonReferencePrice) : null,
      amazonReferenceCapturedAt: String(payload?.amazonReferenceCapturedAt || ''),
      currency: String(payload?.currency || 'EUR'),
      images: Array.isArray(payload?.images) ? payload.images.slice(0, 8) : [],
      environment: String(payload?.environment || 'production')
    };
  }

  async function checkSavedTask(session, payload, saved) {
    if (!saved?.taskId) return null;
    const response = await requestSellerAction(session, 'draft-status', feedTaskLookup(payload, saved.taskId, saved.sku));
    if (!response.ok) {
      return null;
    }
    const body = response.body || {};
    const complete = body.complete === true;
    const successCount = Number(body.successCount || 0);
    const failureCount = Number(body.failureCount || 0);
    if (complete && failureCount > 0 && successCount === 0) {
      forgetDraftTask(payload);
      return { retryAllowed: true, body };
    }
    return { retryAllowed: false, body };
  }

  async function pollDraftTask(session, payload, taskId, sku) {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const response = await requestSellerAction(session, 'draft-status', feedTaskLookup(payload, taskId, sku));
      if (!response.ok) return null;
      const body = response.body || {};
      if (body.complete === true) {
        if (body.feedConfirmed !== true && Number(body.failureCount || 0) > 0 && Number(body.successCount || 0) === 0) {
          forgetDraftTask(payload);
        }
        return body;
      }
    }
    return null;
  }

  async function createSellerHubDraftFromButton(event) {
    event?.preventDefault?.();
    event?.stopImmediatePropagation?.();

    if (typeof state === 'undefined' || !state?.product) {
      setStatus('Bitte zuerst „Amazon-Produkt importieren“ auswählen oder ein vorbereitetes Sammelkorb-Produkt laden.', 'warn');
      return;
    }
    if (state.designerRunning) {
      setStatus('Der Listing Designer bereitet den Artikel noch vor. Erst nach Abschluss den eBay-Entwurf erstellen.', 'warn');
      return;
    }

    let built;
    try {
      built = typeof safeDraftPayload === 'function' ? safeDraftPayload() : { data: null, error: 'Draft-Payload ist nicht verfügbar.' };
    } catch (error) {
      setStatus(error?.message || 'eBay-Daten konnten nicht gelesen werden.', 'err');
      return;
    }
    if (built?.error || !built?.data) {
      setStatus(built?.error || 'eBay-Daten konnten nicht gelesen werden.', 'err');
      return;
    }

    if (createSellerHubDraftFromButton.running) {
      setStatus('Ein eBay-Entwurf wird bereits verarbeitet. Es wurde kein weiterer Auftrag gesendet.', 'warn');
      return;
    }
    const payload = { ...built.data };
    delete payload.offerId;
    const categoryId = String(payload.categoryId || '').trim();
    if (!/^\d{2,12}$/.test(categoryId)) {
      setStatus('Keine gültige eBay-Kategorie vorhanden. Bitte im Listing Designer eine passende Kategorie suchen und übernehmen. Es wurde kein Entwurf erstellt.', 'err');
      return;
    }

    // Reuse the same local gate as the original draft button. A bridge must
    // not silently bypass required attributes or the explicit rights check.
    let validationError;
    try {
      validationError = typeof validateDraftInput === 'function'
        ? validateDraftInput(payload) : 'Entwurfsprüfung nicht verfügbar. Extension bitte neu laden.';
    } catch (error) {
      validationError = error?.message || 'Entwurfsprüfung fehlgeschlagen.';
    }
    if (validationError) {
      setStatus(validationError, 'err');
      return;
    }
    createSellerHubDraftFromButton.running = true;
    try {
      setStatus('eBay-Entwurf wird an Seller Hub übergeben …', 'warn');
      const session = await readSellerSession();
      const saved = savedDraftTask(payload);
      if (saved?.taskId) {
        const existing = await checkSavedTask(session, payload, saved);
        if (!existing) {
          setStatus('Der vorhandene eBay-Task konnte nicht geprüft werden. Es wurde kein neuer Entwurf angelegt. Bitte später erneut prüfen oder „Vorhandenen Entwurf mit ELYON abgleichen“ verwenden.', 'warn');
          return;
        }
        if (!existing.retryAllowed) {
          setStatus(statusTextFromTask(existing.body), 'warn');
          return;
        }
      }

      const response = await requestSellerAction(session, 'create-draft', payload);
      const result = response.body || {};
      if (!response.ok || result.ok === false || !result.taskId) {
        setStatus(result.message || result.error || 'eBay-Entwurf konnte nicht erstellt werden.', 'err');
        return;
      }

      rememberDraftTask(payload, result);
      setStatus(statusTextFromTask(result), 'warn');
      const completed = await pollDraftTask(session, payload, result.taskId, result.sku);
      if (completed) {
        setStatus(statusTextFromTask(completed), Number(completed.failureCount || 0) > 0 ? 'err' : 'warn');
      }
    } catch (error) {
      setStatus(`eBay-Entwurf konnte nicht erstellt werden. ${error?.message || ''}`.trim(), 'err');
    } finally {
      createSellerHubDraftFromButton.running = false;
    }
  }

  async function syncExistingSellerHubDraft(event) {
    event?.preventDefault?.();
    event?.stopImmediatePropagation?.();
    let built;
    try {
      built = typeof safeDraftPayload === 'function' ? safeDraftPayload() : null;
    } catch {}
    const payload = built?.data || {};
    const identity = resolveRecoverySku(payload);
    let chosen = selectedRecoveryChoice();
    // If an Amazon product is loaded, an explicitly selected old task must
    // never be silently linked to a different product.
    if (chosen && !identity.error && chosen.sku !== identity.sku) {
      setStatus('Der ausgewählte eBay-Entwurf passt nicht zur aktuell eingelesenen Amazon-ASIN. Bitte den richtigen Artikel wählen. Es wurde nichts verändert.', 'warn');
      return;
    }
    if (identity.error) {
      if (!identity.error.startsWith('Keine gültige Amazon-ASIN gefunden.')) {
        setStatus(identity.error, 'warn');
        return; // Conflicting ASINs are never bypassed by recovered candidates.
      }
      if (!chosen) {
        setStatus('Keine ASIN mehr im Popup – vorhandene eBay-Draft-Tasks werden gelesen …', 'warn');
        try {
          const session = await readSellerSession();
          const response = await requestSellerAction(session, 'list-draft-recovery-candidates',
            { environment: 'production' });
          const server = response.ok && Array.isArray(response.body?.candidates)
            ? response.body.candidates : [];
          const available = [...recoveryChoicesFromLocalTasks(), ...server];
          const deleted = readDeletedTaskIds();
          const deduped = [...new Map(available.filter(candidate => !deleted.has(String(candidate?.taskId || '')))
            .filter((candidate) =>
            /^AMZ-[A-Z0-9]{10}$/.test(String(candidate.sku || '').toUpperCase())
            && /^[A-Za-z0-9_-]{3,220}$/.test(String(candidate.taskId || '')))
            .map((candidate) => [String(candidate.sku).toUpperCase() + ':' + candidate.taskId, candidate])).values()];
          if (!deduped.length) {
            setStatus((response.body?.message || '') +
              '\nKein bestehender eBay-Draft mit verifizierbarer Amazon-SKU gefunden. Bitte die ursprüngliche Amazon-Produktseite öffnen oder ihre ASIN eingeben. Es wurde nichts verändert.', 'warn');
            return;
          }
          if (deduped.length > 1) {
            if (showRecoveryChoices(deduped)) {
              setStatus('Mehrere eBay-Entwürfe gefunden. Die GELB MARKIERTE AUSWAHL steht direkt unter dieser Meldung. Bitte einen Artikel auswählen und dort auf „Ausgewählten Entwurf mit ELYON abgleichen“ klicken. Kein neuer Entwurf wird angelegt.', 'warn');
            }
            return;
          }
          chosen = deduped[0];
        } catch (error) {
          setStatus('Draft-Suche fehlgeschlagen: ' + String(error?.message || 'unbekannt') +
            '. Bitte die ursprüngliche Amazon-Produktseite öffnen. Kein neuer Entwurf erstellt.', 'warn');
          return;
        }
      }
    }
    const verifiedSku = chosen ? String(chosen.sku).toUpperCase() : identity.sku;
    const originalSource = recoveryAsin(payload.sourceProductId);
    const recoveryPayload = chosen && (identity.error || originalSource !== verifiedSku.slice(4)) ? {
      sku: verifiedSku,
      sourceProductId: 'amazon:' + verifiedSku.slice(4),
      environment: 'production',
      amazonReferencePrice: null,
      amazonReferenceCapturedAt: ''
    } : {
      ...payload,
      sku: verifiedSku,
      sourceProductId: originalSource === verifiedSku.slice(4)
        ? payload.sourceProductId
        : 'amazon:' + verifiedSku.slice(4)
    };
    if (chosen) {
      setStatus('Ausgewählten bestehenden eBay-Task sicher überprüfen und zuordnen …', 'warn');
      try {
        const session = await readSellerSession();
        await recoverSelectedTask(session, recoveryPayload, chosen);
      } catch (error) {
        setStatus('Abgleich fehlgeschlagen: ' + String(error?.message || 'unbekannt') +
          '. Kein neuer eBay-Entwurf erstellt.', 'warn');
      }
      return;
    }
    const key = sourceKey(recoveryPayload);
    const savedTasks = readDraftTasks();
    const saved = (key && savedTasks[key]) || (sourceKey(payload) && savedTasks[sourceKey(payload)]) || null;
    if (!saved?.taskId) {
      // The original Chrome extension may have been replaced and lost localStorage.
      // Search only authenticated eBay FX_DRAFT / legacy FX_LISTING history by exact SKU.
      // This action is read-only towards eBay; no new draft can be created.
      setStatus('Keine lokale Task-ID gefunden. Suche vorhandenen eBay-Feed anhand der SKU …', 'warn');
      try {
        const session = await readSellerSession();
        const response = await requestSellerAction(session, 'recover-draft', feedTaskLookup(recoveryPayload, '', identity.sku));
        if (!response.ok || response.body?.ok !== true) {
          setStatus(response.body?.message || 'Kein passender Feed-Task gefunden. Es wurde kein neuer Entwurf erstellt.', 'warn');
          return;
        }
        // The normal draft recovery is independent from the optional batch collector.
        // Only the verified eBay task is cached; no new draft or batch update is needed.
        rememberDraftTask(recoveryPayload, response.body);
        setStatus(statusTextFromTask(response.body), draftSyncTone(response.body));
      } catch (error) {
        setStatus('eBay-Feed-Wiederherstellung fehlgeschlagen: ' + String(error?.message || 'Unbekannter Fehler'), 'err');
      }
      return;
    }
    setStatus('Vorhandenen eBay-Feed-Task prüfen und mit ELYON synchronisieren …', 'warn');
    try {
      const session = await readSellerSession();
      // The status endpoint does not independently establish the uploaded SKU.
      // For a freshly prepared product, use the existing exact-SKU CSV recovery
      // against the same saved task to hydrate or refresh completion data.
      if (saved.sku === verifiedSku && typeof draftCompletionSnapshot === 'function' &&
          draftCompletionSnapshot(recoveryPayload, verifiedSku)) {
        await recoverSelectedTask(session, recoveryPayload, {taskId: saved.taskId, sku: saved.sku});
        return;
      }
      const result = await checkSavedTask(session, recoveryPayload, saved);
      if (!result) {
        setStatus('Der gespeicherte eBay-Task konnte nicht geprüft werden. Kein neuer eBay-Entwurf wurde angelegt.', 'warn');
        return;
      }
      setStatus(statusTextFromTask(result.body), draftSyncTone(result.body));
    } catch (error) {
      setStatus('Abgleich fehlgeschlagen: ' + String(error?.message || 'Unbekannter Fehler'), 'err');
    }
  }

  // Runs only in the user-selected, already existing draft tab via activeTab.
  // Self-contained because Chrome serializes executeScript functions.
  async function completeOpenDraft(request = {}) {
    const clean = value => String(value ?? '').trim();
    const norm = value => clean(value).normalize('NFKC').toLowerCase().replace(/\s+/g,' ');
    const optionNorm = value => norm(value).replace(/\s*[\[(]\s*\d+\s+(?:angebote|listings)\s*[\])]\s*$/i,'');
    const all = (root, selector) => Array.from(root?.querySelectorAll?.(selector) || []);
    const visible = el => {
      if (!el?.isConnected || el.hidden || el.disabled || el.closest?.('[hidden],[aria-hidden="true"]')) return false;
      const style = getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0' &&
        (typeof el.getClientRects !== 'function' || el.getClientRects().length > 0);
    };
    const controls = (root, allowReadOnly=false) => all(root,'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]),textarea,select,[role="combobox"],button[aria-haspopup="listbox"]')
      .filter(el => visible(el) && (allowReadOnly||!el.readOnly) && el.getAttribute?.('aria-disabled') !== 'true');
    const labelNorm = value => norm(value).replace(/\s*(?:\*|\((?:erforderlich|required|pflichtfeld)\))\s*$/i,'').trim();
    const labels = el => [
      el.getAttribute?.('aria-label'), el.getAttribute?.('name'),
      ...Array.from(el.labels || [], label=>label.textContent),
      ...clean(el.getAttribute?.('aria-labelledby')).split(/\s+/).filter(Boolean).map(id=>document.getElementById(id)?.textContent)
    ].filter(Boolean).map(labelNorm);
    const exact = (a,b) => norm(a) === norm(b);
    const draftId = () => {
      const url = new URL(location.href);
      const id = url.searchParams.get('draftId');
      return url.origin === 'https://www.ebay.de' && /^\/lstng\/?$/.test(url.pathname) &&
        /^\d{5,20}$/.test(id || '') && url.searchParams.get('mode') === 'AddItem' ? id : '';
    };
    const sku = () => {
      const aliases = ['sku','custom label','custom label (sku)','custom label sku','benutzerdefinierte kennzeichnung','benutzerdefinierte kennzeichnung (sku)','benutzerdefiniertes etikett (sku)','artikelnummer (sku)','bestandseinheit (sku)'];
      // Read the explicit labelled identity even while an editor dialog hides
      // the background form from accessibility. Never use titles/body text.
      const inputs = all(document,'input:not([type="hidden"]),textarea').filter(el =>
        el.isConnected && (el.tagName==='TEXTAREA'||(el.tagName==='INPUT' &&
        ['text',''].includes(clean(el.type || el.getAttribute?.('type')).toLowerCase()))));
      const fields = new Set(inputs.filter(el=>labels(el).some(label=>aliases.includes(label))));
      // German Seller Hub renders an unlabelled text input beside an exact
      // field-specific help button; its separate visibility checkbox is not SKU.
      // Resolve only within the nearest bounded ancestor containing one text
      // control; never search for an AMZ-looking string across the whole page.
      const helpButtons=all(document,'button').filter(el=>el.isConnected &&
        /^hilfe-tipp zu feld bestandseinheit \(sku\)$/i.test(clean(el.getAttribute?.('aria-label'))));
      for(const button of helpButtons){
        let parent=button.parentElement;
        for(let depth=0;parent && parent!==document.body && parent!==document.documentElement && depth<6;depth++,parent=parent.parentElement){
          const candidates=inputs.filter(el=>parent.contains(el));
          if(candidates.length>1)return '';
          if(candidates.length===1){fields.add(candidates[0]);break;}
        }
      }
      const values = [...fields].map(el=>String(el.value ?? ''));
      if (!values.length || values.some(v=>!/^AMZ-[A-Z0-9]{10}$/.test(v))) return '';
      return new Set(values).size === 1 ? values[0] : '';
    };
    const id = draftId(), pageSku = sku();
    if (!id || !pageSku) return {ok:false,error:'Kein eindeutig identifizierbarer eBay-Entwurf. Öffne den vorhandenen Entwurf und blende gegebenenfalls das SKU-Feld ein.'};
    if (request.mode === 'probe') return {ok:true,draftId:id,sku:pageSku};
    const data = request.completion;
    if (request.mode !== 'fill' || !data || request.draftId !== id || data.sku !== pageSku) return {ok:false,error:'Entwurf oder SKU stimmt nicht überein. Nichts geändert.'};
    const stillCurrent = () => draftId() === id && sku() === pageSku;
    const result = {ok:true,sku:pageSku,draftId:id,filled:[],skipped:[],existing:[],savedOrPublished:false};
    const field = (root, names, predicate = ()=>true, allowReadOnly=false) => {
      const keys = names.map(labelNorm);
      const pool = controls(root,allowReadOnly).filter(predicate);
      const direct = pool.filter(el => labels(el).some(label=>keys.includes(label)));
      if (direct.length) return direct.length === 1 ? direct[0] : null;
      // Seller Hub sometimes exposes an unlabelled input beside a section
      // heading. Only accept a unique control within a tightly scoped ancestor.
      const headings = all(root,'label,legend,h2,h3,h4,h5,span,div,p').filter(el=>visible(el) && keys.includes(labelNorm(el.textContent)) && !controls(el).length);
      const found = new Set();
      for (const heading of headings) {
        let parent=heading.parentElement;
        for (let depth=0;parent && parent!==root && depth<4;depth++,parent=parent.parentElement) {
          const candidates=pool.filter(el=>parent.contains(el));
          if(candidates.length===1){found.add(candidates[0]);break;}
          if(candidates.length>1)break;
        }
      }
      return found.size===1?[...found][0]:null;
    };
    const isCombo = el => el?.getAttribute?.('role') === 'combobox' || el?.getAttribute?.('aria-haspopup') === 'listbox' || !!el?.getAttribute?.('aria-controls');
    const currentValue = el => {
      if (clean(el?.value) || clean(el?.getAttribute?.('aria-valuetext')) || clean(el?.getAttribute?.('data-value'))) return true;
      if (el?.tagName === 'SELECT') return !!clean(el.value);
      if (el?.tagName === 'BUTTON' || (el?.tagName !== 'INPUT' && isCombo(el))) return !!clean(el.textContent) && !/^(?:bitte (?:aus)?wählen|auswählen|select|keine auswahl)$/i.test(clean(el.textContent));
      return false;
    };
    const setNative = (el,value) => {
      if (!stillCurrent() || !visible(el) || currentValue(el)) return false;
      const proto=el.tagName==='SELECT'?HTMLSelectElement.prototype:el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
      const setter=Object.getOwnPropertyDescriptor(proto,'value')?.set;
      if(!setter)return false;
      setter.call(el,value);
      el.dispatchEvent(new Event('input',{bubbles:true}));
      el.dispatchEvent(new Event('change',{bubbles:true}));
      return stillCurrent() && visible(el) && clean(el.value)===clean(value);
    };
    const safeListClick = el => {
      if(!stillCurrent() || !visible(el) || /speichern|veröffentlichen|einstellen|publish|submit|save|löschen|delete/i.test(clean(el.getAttribute?.('aria-label') || el.textContent)))return false;
      el.click();return true;
    };
    const choiceScope = (el, root) => {
      let parent=el.parentElement;
      for(let depth=0;parent && parent!==document.body && parent!==root && depth<5;depth++,parent=parent.parentElement){
        const others=controls(parent).filter(control=>control!==el &&
          control.getAttribute?.('aria-label')!=='Suchen oder eigene Angaben machen. Suchergebnisse werden unten angezeigt');
        if(others.length)break;
        if(all(parent,'[role="option"],[role="menuitemradio"],li').length)return parent;
      }
      return null;
    };
    const optionNodes = root => all(root,'[role="option"],[role="menuitemradio"],li').filter(visible);
    async function fill(root, names, value, {choiceOnly=false, explicitControl=null}={}) {
      const name=names[0], wanted=clean(value);
      if(!wanted){result.skipped.push(name+': keine gespeicherten Daten');return;}
      if(!stillCurrent()){result.skipped.push(name+': Entwurf gewechselt');return;}
      const el=explicitControl||field(root,names);
      if(!el){result.skipped.push(name+': Feld nicht eindeutig sichtbar');return;}
      if(currentValue(el)){result.existing.push(name);return;}
      if(el.tagName==='SELECT'){
        const matches=Array.from(el.options||[]).filter(opt=>!opt.disabled && clean(opt.value) && (exact(opt.value,wanted)||optionNorm(opt.textContent)===optionNorm(wanted)));
        if(matches.length===1 && setNative(el,matches[0].value)){result.filled.push(name);return;}
      }else if(isCombo(el) || (choiceOnly && (el.tagName==='BUTTON'||(el.tagName==='INPUT' && ['text',''].includes(clean(el.type)))))){
        const before=new Set(optionNodes(document));
        if(safeListClick(el)){
          await new Promise(resolve=>setTimeout(resolve,220));
          const listIds=clean(el.getAttribute('aria-controls')||el.getAttribute('aria-owns')).split(/\s+/).filter(Boolean);
          const linked=listIds.map(x=>document.getElementById(x)).filter(Boolean);
          const scoped=choiceScope(el,root);
          const eligible=()=>optionNodes(document).filter(opt=>linked.length?linked.some(list=>list.contains(opt)):
            scoped?scoped.contains(opt):(!before.has(opt)&&opt.getAttribute?.('role')==='option'));
          let options=eligible();
          const selected=()=>options.some(opt=>opt.getAttribute?.('aria-selected')==='true' || opt.getAttribute?.('aria-checked')==='true');
          if(selected()){result.existing.push(name);return;}
          let matches=options.filter(opt=>optionNorm(opt.textContent)===optionNorm(wanted));
          // The observed attributes.* chooser has a dedicated search field.
          // Filter available values, never commit free text or press Enter.
          if(!matches.length && explicitControl && scoped && clean(el.getAttribute?.('name')).startsWith('attributes.')){
            const searches=controls(scoped).filter(node=>node.tagName==='INPUT' &&
              node.getAttribute?.('aria-label')==='Suchen oder eigene Angaben machen. Suchergebnisse werden unten angezeigt');
            if(searches.length===1 && !currentValue(searches[0]) && stillCurrent()){
              setNative(searches[0],wanted);
              await new Promise(resolve=>setTimeout(resolve,300));
              options=eligible();
              if(selected()){result.existing.push(name);return;}
              matches=options.filter(opt=>optionNorm(opt.textContent)===optionNorm(wanted));
            }
          }
          if(matches.length===1 && safeListClick(matches[0])){
            await new Promise(resolve=>setTimeout(resolve,220));
            const displayed=el.value||el.getAttribute?.('aria-valuetext')||el.getAttribute?.('data-value')||el.textContent;
            if(stillCurrent() && optionNorm(displayed)===optionNorm(wanted)){result.filled.push(name);return;}
            result.skipped.push(name+': Auswahl ausgelöst, Übernahme im Formular nicht bestätigt');return;
          }
        }
      }else if(!choiceOnly && ['INPUT','TEXTAREA'].includes(el.tagName) &&
        (el.tagName==='TEXTAREA'||['text','email','tel','url',''].includes(clean(el.type))) &&
        !el.getAttribute?.('list') && setNative(el,wanted)){result.filled.push(name);return;}
      result.skipped.push(name+': kein sicher passender Wert/Feldtyp');
    }
    const categoryMatches = () => {
      const expected=clean(data.categoryName).split(/\s*[>›]\s*/).at(-1);
      const categoryIdField=field(document,['Kategorie-ID','Category ID']);
      if(categoryIdField && clean(categoryIdField.value)) return clean(categoryIdField.value)===clean(data.categoryId);
      const buttons=all(document,'button').filter(el=>visible(el)&&el.getAttribute?.('name')==='categoryId');
      if(buttons.length)return buttons.length===1 && !!expected && exact(buttons[0].textContent,expected);
      const keys=['kategorie','artikelkategorie','category','item category'];
      const heads=all(document,'h2,h3,h4,h5,legend,label,span,div').filter(el=>visible(el)&&!el.children.length&&keys.includes(norm(el.textContent)));
      if(!expected)return false;
      return heads.some(head=>{
        let parent=head.parentElement;
        for(let i=0;parent&&parent!==document.body&&i<4;i++,parent=parent.parentElement){
          if(clean(parent.innerText).length>600)break;
          if(all(parent,'span,div,p,button,a').some(el=>visible(el)&&!el.children.length&&
            exact(clean(el.textContent).split(/\s*[>›]\s*/).at(-1),expected)))return true;
        }
        return false;
      });
    };
    // These controls are only selected from exact existing options, never
    // created and never overwritten. No policy names are invented.
    const findLocation = ()=>all(document,'[role="dialog"],dialog').filter(el=>visible(el)&&/artikelstandort|item location/i.test(clean(el.innerText)));
    const settingsOpen=findLocation();
    const settingsDialog=settingsOpen.length===1 && /ihre einstellungen/i.test(clean(settingsOpen[0].innerText)) ? settingsOpen[0] : null;
    // The modal hides the main editor. Do not target controls behind it.
    if(!settingsDialog){
    for(const [label,key] of [['Versandbedingungen','fulfillment'],['Zahlungsbedingungen','payment']]){
      await fill(document,[label],data.policies?.[key]?.name,{choiceOnly:true});
    }
    const aspectScopes=new Set();
    for(const heading of all(document,'h2,h3,h4,h5,legend,span,div').filter(el=>visible(el)&&!el.children.length&&['artikelmerkmale','item specifics'].includes(norm(el.textContent)))){
      let parent=heading.parentElement;
      for(let depth=0;parent&&parent!==document.body&&depth<5;depth++,parent=parent.parentElement){
        if(controls(parent).length && !/versandbedingungen|zahlungsbedingungen|artikelstandort|listing-beschreibung/i.test(clean(parent.innerText))){
          aspectScopes.add(parent);break;
        }
      }
    }
    const namedAspects=all(document,'button').filter(el=>visible(el)&&clean(el.getAttribute?.('name')).startsWith('attributes.'));
    if(categoryMatches()&&(namedAspects.length||aspectScopes.size===1)){
      const aspectScope=[...aspectScopes][0]||document;
      for(const [name,values] of Object.entries(data.itemSpecifics||{})){
        if(!Array.isArray(values)||values.length!==1){result.skipped.push(name+': Mehrfachwert manuell prüfen');continue;}
        // Do not treat policy, identity, price or action controls as aspects.
        if(/sku|preis|price|versand|rücknahme|zahlung|standort|postleitzahl|speichern|veröffentlichen|einstellen|beschreibung|titel|kategorie/i.test(name)){continue;}
        const exactButtons=namedAspects.filter(el=>el.getAttribute('name')==='attributes.'+name && labels(el).includes(labelNorm(name)));
        if(namedAspects.length){
          if(exactButtons.length!==1){result.skipped.push(name+': Merkmalsfeld nicht eindeutig sichtbar');continue;}
          await fill(aspectScope,[name],values[0],{choiceOnly:true,explicitControl:exactButtons[0]});
        }else await fill(aspectScope,[name],values[0]);
      }
    }else result.skipped.push('Artikelmerkmale: Kategorie oder Merkmalsbereich nicht eindeutig bestätigt');
    }
    // Return policy and dispatch location live in the same settings dialog.
    // Leave "Fertig" to the seller; never apply or close the modal ourselves.
    const needsLocation=request.locationConfirmed===true && data.location?.city && data.location?.postalCode && data.location?.country==='DE';
    let scopes=findLocation();
    const returnName=data.policies?.return?.name;
    if(!settingsDialog && !scopes.length && field(document,['Rücknahmebedingungen'])){
      await fill(document,['Rücknahmebedingungen'],returnName,{choiceOnly:true});
    }
    if(needsLocation || settingsDialog || (returnName && !field(document,['Rücknahmebedingungen']))){
      if(!scopes.length){
        const edits=all(document,'button').filter(el=>visible(el)&&exact(el.getAttribute('aria-label'),'Ihre Einstellungen - bearbeiten'));
        if(edits.length===1&&safeListClick(edits[0])){await new Promise(resolve=>setTimeout(resolve,250));scopes=findLocation();}
      }
      if(scopes.length===1){
        if(/ihre einstellungen/i.test(clean(scopes[0].innerText)))await fill(scopes[0],['Rücknahmebedingungen'],returnName,{choiceOnly:true});
        if(needsLocation){
        const country=field(scopes[0],['Land','Land oder Region','Land/Region','Country','Country/Region'],()=>true,true);
        const countryLabel=country?.tagName==='SELECT'?country.selectedOptions?.[0]?.textContent:country?.value||country?.getAttribute?.('aria-valuetext');
        if(['de','deutschland','germany'].includes(norm(countryLabel))){
          await fill(scopes[0],['Ort','Stadt','City'],data.location.city);
          await fill(scopes[0],['Postleitzahl','PLZ','Postal code'],data.location.postalCode);
        }else result.skipped.push('Artikelstandort: Land nicht eindeutig Deutschland');
        }else result.skipped.push('Artikelstandort: tatsächlichen Versandort bestätigen');
        if(/ihre einstellungen/i.test(clean(scopes[0].innerText))){
          result.skipped.push('Einstellungen: Angaben prüfen und bei eBay Fertig klicken; danach Hauptformular bei Bedarf erneut ergänzen');
          return result;
        }
      }else result.skipped.push('Artikelstandort/Rücknahme: Einstellungsdialog nicht eindeutig sichtbar');
    }else if(!needsLocation)result.skipped.push('Artikelstandort: tatsächlichen Versandort bestätigen');
    // GPSR contacts are only eligible when complete and the correct form is
    // already open. Never create contact records or click their save buttons.
    for(const [heading,contact] of [['Produkthersteller',data.manufacturer],['Verantwortliche Person',data.responsiblePerson]]){
      if(!contact){result.skipped.push(heading+': vollständige belegte Kontaktdaten fehlen');continue;}
      const scopes=all(document,'[role="dialog"],dialog,fieldset').filter(el=>visible(el)&&
        all(el,'h2,h3,h4,legend').some(h=>visible(h)&&exact(h.textContent,heading)));
      if(scopes.length!==1){result.skipped.push(heading+': Kontaktformular zuerst öffnen');continue;}
      const scope=scopes[0];
      const country=field(scope,['Land','Land oder Region','Land/Region','Country'],()=>true,true);
      const countryLabel=country?.tagName==='SELECT'?country.selectedOptions?.[0]?.textContent:country?.value||country?.getAttribute?.('aria-valuetext');
      const matchesCountry=norm(countryLabel)===norm(contact.country)||(contact.country==='DE'&&['deutschland','germany'].includes(norm(countryLabel)));
      if(!matchesCountry){result.skipped.push(heading+': Land im Kontaktformular zuerst prüfen');continue;}
      for(const [names,value] of [
        [['Firmenname','Unternehmensname','Name des Unternehmens','Company name'],contact.companyName],
        [['Straße und Hausnummer','Adresszeile 1','Address line 1'],contact.addressLine1],
        [['Ort','Stadt','City'],contact.city],[['Postleitzahl','PLZ','Postal code'],contact.postalCode],
        [['E-Mail','E-Mail-Adresse','Email'],contact.email],[['Telefon','Telefonnummer','Phone'],contact.phone],
        [['Website','Kontakt-URL','Contact URL'],contact.contactUrl]
      ]) if(value)await fill(scope,names,value);
    }
    return result;
  }

  function completionTaskForSku(sku) {
    const matches=Object.values(readDraftTasks()).filter(task=>task?.sku===sku&&task?.completion?.sku===sku&&task.taskId);
    if(matches.length!==1 || !Number.isFinite(matches[0].completion.capturedAt) ||
      matches[0].completion.capturedAt>Date.now() || Date.now()-matches[0].completion.capturedAt>7*24*60*60*1000)return null;
    return matches[0];
  }

  async function completeDraftFromButton(event) {
    event?.preventDefault?.();
    if(completeDraftFromButton.running)return;
    completeDraftFromButton.running=true;
    try{
      const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
      const url=new URL(tab?.url||'');
      if(!tab?.id||url.origin!=='https://www.ebay.de'||!/^\/lstng\/?$/.test(url.pathname)||!url.searchParams.get('draftId')||url.searchParams.get('mode')!=='AddItem'){
        setStatus('Öffne zuerst den vorhandenen eBay-Entwurf (nicht ein aktives Angebot).','warn');return;
      }
      const run=async args=>(await chrome.scripting.executeScript({target:{tabId:tab.id},func:completeOpenDraft,args:[args]}))?.[0]?.result;
      const probe=await run({mode:'probe'});
      if(!probe?.ok){setStatus(probe?.error||'Entwurf nicht eindeutig lesbar.','warn');return;}
      const task=completionTaskForSku(probe.sku);
      if(!task){setStatus('Keine eindeutigen aktuellen Ergänzungsdaten zu '+probe.sku+'. Amazon-Artikel erneut importieren, Designer prüfen und vorhandenen Entwurf mit ELYON abgleichen. Keinen neuen Entwurf erstellen.','warn');return;}
      const location=task.completion.location;
      const locationConfirmed=location?.country==='DE'&&!!location.city&&!!location.postalCode&&window.confirm('Ist '+location.postalCode+' '+location.city+' tatsächlich der Versandort dieses Artikels? Nur bei korrekter Herkunft bestätigen. Andere Felder werden auch bei Abbrechen ergänzt.');
      const result=await run({mode:'fill',draftId:probe.draftId,completion:task.completion,locationConfirmed:Boolean(locationConfirmed)});
      if(!result?.ok){setStatus(result?.error||'Formular konnte nicht eindeutig geprüft werden.','warn');return;}
      setStatus('Entwurf '+result.sku+': '+result.filled.length+' Feld(er) ergänzt, '+result.existing.length+' bereits befüllt. '+(result.skipped.length?'Offen: '+result.skipped.join(' · ')+'. ':'')+'Bitte bei eBay kontrollieren und ggf. Dialog bestätigen. Kein Speichern- oder Veröffentlichen-Klick ausgelöst.','warn');
    }catch(error){setStatus('Entwurfsergänzung nicht vollständig bestätigt: '+String(error?.message||'Unbekannter Fehler')+'. Bitte im geöffneten Entwurf prüfen; nichts erneut erstellen.','warn');}
    finally{completeDraftFromButton.running=false;}
  }

  function openSellerHubDrafts(event) {
    event?.preventDefault?.();
    event?.stopImmediatePropagation?.();
    if (typeof openTab === 'function') openTab(SELLER_HUB_DRAFTS_URL);
    else window.open(SELLER_HUB_DRAFTS_URL, '_blank', 'noopener');
  }

  function clarifyDraftUi() {
    const mainButton = document.getElementById('prepareDraftMain');
    const mainStrong = mainButton?.querySelector('strong');
    const mainSub = mainButton?.querySelector('span');
    if (mainStrong) mainStrong.textContent = 'eBay-Entwurf';
    if (mainSub) mainSub.textContent = 'Per eBay-Feed – im Seller Hub prüfen';

    ['prepareDraftEbay', 'prepareDraft'].forEach((id) => {
      const button = document.getElementById(id);
      if (!button) return;
      button.disabled = false;
      button.textContent = 'eBay-Entwurf';
      button.title = 'Sendet einen unveröffentlichten FX_DRAFT-Feed an eBay. Die Sichtbarkeit im Seller Hub muss danach geprüft werden.';
    });
    if (mainButton) {
      mainButton.disabled = false;
      mainButton.title = 'Sendet einen unveröffentlichten FX_DRAFT-Feed an eBay. Die Sichtbarkeit im Seller Hub muss danach geprüft werden.';
    }

    const ebayButton = document.getElementById('prepareDraftEbay');
    const card = ebayButton?.closest('.card');
    const note = card?.querySelector('p.small');
    if (note) {
      note.textContent = 'Der Button übermittelt einen unveröffentlichten FX_DRAFT-Feed an eBay. Eine erfolgreiche Feed-Verarbeitung ist noch kein Beweis für einen sichtbaren Entwurf: Bitte anschließend unter Angebote → Entwürfe prüfen.';
    }

    const draftButton = document.getElementById('prepareDraftEbay');
    if (draftButton && !document.getElementById('syncSellerHubDraft')) {
      const sync = document.createElement('button');
      sync.id = 'syncSellerHubDraft';
      sync.type = 'button';
      sync.className = 'btn';
      sync.textContent = '🔄 Vorhandenen Entwurf mit ELYON abgleichen';
      sync.title = 'Gleicht einen bestehenden eBay-Feed-Task ab; falls die lokale Task-ID fehlt, erfolgt die Suche anhand der SKU in der eBay-Feed-Historie. Erstellt keinen neuen Entwurf.';
      sync.addEventListener('click', syncExistingSellerHubDraft);
      draftButton.insertAdjacentElement('afterend', sync);
    }

    const publishButton = document.getElementById('publishEbay');
    if (publishButton) {
      publishButton.disabled = false;
      publishButton.textContent = 'Entwürfe öffnen';
      publishButton.title = 'Seller Hub → Angebote → Entwürfe öffnen';
    }
  }

  function installDraftHandlers() {
    const complete=document.getElementById('completeOpenEbayDraft');
    if(complete && complete.dataset.sellerHubDraftHandler!=='1'){
      complete.dataset.sellerHubDraftHandler='1';
      complete.addEventListener('click',completeDraftFromButton);
    }
    ['prepareDraftMain', 'prepareDraft', 'prepareDraftEbay'].forEach((id) => {
      const button = document.getElementById(id);
      if (button && button.dataset.sellerHubDraftHandler !== '1') {
        button.dataset.sellerHubDraftHandler = '1';
        button.addEventListener('click', createSellerHubDraftFromButton, true);
      }
    });
    const publishButton = document.getElementById('publishEbay');
    if (publishButton && publishButton.dataset.sellerHubDraftHandler !== '1') {
      publishButton.dataset.sellerHubDraftHandler = '1';
      publishButton.addEventListener('click', openSellerHubDrafts, true);
    }
  }

  try {
    setDraftButtonsEnabled = function sellerHubDraftButtons() {
      clarifyDraftUi();
    };
    setPublishButtonsEnabled = function sellerHubDraftOpenButton() {
      clarifyDraftUi();
    };
  } catch {}

  function initSellerHubDraftFlow() {
    clarifyDraftUi();
    installDraftHandlers();
    const select = document.getElementById('elyonRecoveryDraftChoice');
    const confirm = document.getElementById('elyonRecoveryDraftConfirm');
    const cleanup = document.getElementById('elyonRecoveryDraftDeleteInElyon');
    if (select && confirm) {
      select.addEventListener('change', () => {
        const missing = !selectedRecoveryChoice();
        confirm.disabled = missing;
        if (cleanup) cleanup.disabled = missing;
      });
      confirm.addEventListener('click', async (event) => {
        if (selectedRecoveryChoice()) await syncExistingSellerHubDraft(event);
      });
      if (cleanup) cleanup.addEventListener('click', markSelectedFeedManuallyDeleted);
    }
    // The popup is destroyed when Chrome closes it. Restore previously
    // discovered candidate choices so a user can open it again and select.
    restoreRecoveryChoices();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initSellerHubDraftFlow, { once: true });
  } else {
    initSellerHubDraftFlow();
  }

  sellerLifecycleAction = directSellerLifecycleAction;
})();

