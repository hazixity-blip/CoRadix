// CoRadix classroom — Cloud Functions (codebase: "classroom")
// Creates Google Meet links automatically (via Google Calendar) so nobody copies links around.
// Secrets (never in the repo): GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN

const crypto = require('crypto');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue, Timestamp } = require('firebase-admin/firestore');

initializeApp();
const db = getFirestore();

const G_ID = defineSecret('GOOGLE_CLIENT_ID');
const G_SECRET = defineSecret('GOOGLE_CLIENT_SECRET');
const G_REFRESH = defineSecret('GOOGLE_REFRESH_TOKEN');
const OPTS = { region: 'asia-south2', secrets: [G_ID, G_SECRET, G_REFRESH], cors: true, maxInstances: 10 };

const OPEN_BEFORE_MS = 10 * 60 * 1000;   // students may open the class 10 min before start
const GRACE_AFTER_MS = 30 * 60 * 1000;   // and up to 30 min after the scheduled end

/* ---------------- helpers ---------------- */
function cleanStr(v, max) { return typeof v === 'string' ? v.trim().slice(0, max) : ''; }

async function requireAdmin(request) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please log in.');
  const snap = await db.collection('admins').doc(request.auth.uid).get();
  if (!snap.exists) throw new HttpsError('permission-denied', 'Only the academy admin can do this.');
  return snap.data() || {};
}

async function googleAccessToken() {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: G_ID.value(), client_secret: G_SECRET.value(),
      refresh_token: G_REFRESH.value(), grant_type: 'refresh_token'
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    console.error('Google token error', res.status, JSON.stringify(data));
    throw new HttpsError('failed-precondition', 'Google is not connected yet (or the permission expired). Please redo the Google setup step.');
  }
  return data.access_token;
}

async function gcal(token, method, path, body) {
  const res = await fetch('https://www.googleapis.com/calendar/v3' + path, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  if (method === 'DELETE' && (res.ok || res.status === 404 || res.status === 410)) return {};
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error('Calendar API error', method, path, res.status, JSON.stringify(data));
    throw new HttpsError('internal', 'Google could not create the Meet link. Please try again.');
  }
  return data;
}

// Creates a private calendar event on the academy's Google calendar with a Meet link. No guests are added.
async function makeMeet(title, startMs, endMs) {
  const token = await googleAccessToken();
  const ev = await gcal(token, 'POST', '/calendars/primary/events?conferenceDataVersion=1&sendUpdates=none', {
    summary: title,
    visibility: 'private',
    guestsCanSeeOtherGuests: false,
    start: { dateTime: new Date(startMs).toISOString() },
    end: { dateTime: new Date(endMs).toISOString() },
    conferenceData: { createRequest: { requestId: crypto.randomBytes(12).toString('hex'), conferenceSolutionKey: { type: 'hangoutsMeet' } } }
  });
  let link = ev.hangoutLink;
  for (let i = 0; i < 4 && !link; i++) {            // Google sometimes finishes the link a moment later
    await new Promise(r => setTimeout(r, 1000));
    const again = await gcal(token, 'GET', '/calendars/primary/events/' + ev.id + '?conferenceDataVersion=1');
    link = again.hangoutLink;
  }
  if (!link) throw new HttpsError('internal', 'Google did not return a Meet link. Please try again.');
  return { meetLink: link, eventId: ev.id };
}

/* ---------------- createMeetLink (admin): used when confirming a 1-on-1 booking ---------------- */
exports.createMeetLink = onCall(OPTS, async (request) => {
  await requireAdmin(request);
  const title = cleanStr(request.data.title, 100) || 'CoRadix class';
  const startMs = Number(request.data.startTime), endMs = Number(request.data.endTime);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs)
    throw new HttpsError('invalid-argument', 'The end time must be after the start time.');
  const r = await makeMeet(title, startMs, endMs);
  return { meetLink: r.meetLink };
});

/* ---------------- createClassSession (admin): group class for a batch ---------------- */
exports.createClassSession = onCall(OPTS, async (request) => {
  await requireAdmin(request);
  const title = cleanStr(request.data.title, 100);
  const batchName = cleanStr(request.data.batchName, 100);
  const startMs = Number(request.data.startTime), endMs = Number(request.data.endTime);
  if (!title) throw new HttpsError('invalid-argument', 'Please enter a title.');
  if (!batchName) throw new HttpsError('invalid-argument', 'Please choose a batch.');
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs)
    throw new HttpsError('invalid-argument', 'The end time must be after the start time.');
  if (endMs < Date.now()) throw new HttpsError('invalid-argument', 'That time is already in the past.');
  if (endMs - startMs > 8 * 3600 * 1000) throw new HttpsError('invalid-argument', 'A class can be at most 8 hours long.');

  const meet = await makeMeet(title + ' — ' + batchName, startMs, endMs);
  const ref = db.collection('sessions').doc();
  try {
    const batch = db.batch();
    batch.set(ref, {
      title, batchName,
      startTime: Timestamp.fromMillis(startMs), endTime: Timestamp.fromMillis(endMs),
      status: 'scheduled', chatLocked: false,
      createdBy: request.auth.uid, createdAt: FieldValue.serverTimestamp()
    });
    // The Meet link lives in a server-only document; students get it through getMeetLink at class time.
    batch.set(ref.collection('private').doc('meet'), { meetLink: meet.meetLink, eventId: meet.eventId });
    await batch.commit();
    return { sessionId: ref.id };
  } catch (e) {
    console.error('Saving session failed', e);
    throw new HttpsError('internal', 'Could not save the class. Please try again.');
  }
});

/* ---------------- getMeetLink (admin or enrolled student, inside the time window) ---------------- */
exports.getMeetLink = onCall(OPTS, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please log in.');
  const uid = request.auth.uid;
  const sessionId = cleanStr(request.data.sessionId, 200);
  if (!sessionId) throw new HttpsError('invalid-argument', 'Missing class.');
  const ref = db.collection('sessions').doc(sessionId);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError('not-found', 'This class does not exist.');
  const s = snap.data();
  const startMs = s.startTime.toMillis(), endMs = s.endTime.toMillis(), now = Date.now();

  const isOwner = (await db.collection('admins').doc(uid).get()).exists;
  if (!isOwner) {
    const st = await db.collection('students').doc(uid).get();
    if (!st.exists || !s.batchName || st.data().batchName !== s.batchName)
      throw new HttpsError('permission-denied', 'You are not enrolled in this class.');
    if (s.status === 'ended' || now > endMs + GRACE_AFTER_MS) throw new HttpsError('failed-precondition', 'This class has ended.');
    if (now < startMs - OPEN_BEFORE_MS) throw new HttpsError('failed-precondition', 'This class has not opened yet.');
  }
  const priv = await ref.collection('private').doc('meet').get();
  if (!priv.exists) throw new HttpsError('not-found', 'The Meet link is missing for this class.');
  if (isOwner && s.status === 'scheduled') await ref.update({ status: 'live' });
  return { meetLink: priv.data().meetLink };
});

/* ---------------- endClassSession (admin) ---------------- */
exports.endClassSession = onCall(OPTS, async (request) => {
  await requireAdmin(request);
  const ref = db.collection('sessions').doc(cleanStr(request.data.sessionId, 200));
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError('not-found', 'This class does not exist.');
  await ref.update({ status: 'ended' });
  return { ok: true };
});

/* ---------------- deleteClassSession (admin): removes class, calendar event, chat and questions ---------------- */
exports.deleteClassSession = onCall(OPTS, async (request) => {
  await requireAdmin(request);
  const ref = db.collection('sessions').doc(cleanStr(request.data.sessionId, 200));
  const snap = await ref.get();
  if (!snap.exists) return { ok: true };
  const priv = await ref.collection('private').doc('meet').get();
  if (priv.exists && priv.data().eventId) {
    try { const token = await googleAccessToken(); await gcal(token, 'DELETE', '/calendars/primary/events/' + priv.data().eventId + '?sendUpdates=none'); } catch (e) { /* never block deleting */ }
  }
  await db.recursiveDelete(ref);
  return { ok: true };
});
