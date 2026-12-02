// CoRadix classroom — Cloud Functions (codebase: "classroom")
// Creates Google Meet links automatically (via Google Calendar) so nobody copies links around.
// Secrets (never in the repo): GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN

const crypto = require('crypto');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue, Timestamp } = require('firebase-admin/firestore');
const { getMessaging } = require('firebase-admin/messaging');
const { onDocumentCreated, onDocumentUpdated } = require('firebase-functions/v2/firestore');
const { onSchedule } = require('firebase-functions/v2/scheduler');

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

/* ---------------- sendTestPush (any logged-in user): sends a test notification to the caller's own devices ---------------- */
exports.sendTestPush = onCall({ region: 'asia-south2', cors: true, maxInstances: 3 }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please log in.');
  const uid = request.auth.uid;
  const isAdm = (await db.collection('admins').doc(uid).get()).exists;
  const snap = await db.collection(isAdm ? 'admins' : 'students').doc(uid).collection('devices').get();
  const targets = []; snap.forEach(d => { const t = d.data().token; if (t) targets.push({ token: t, ref: d.ref }); });
  if (!targets.length) return { devices: 0, sent: 0, failed: 0 };
  const data = { title: '🔔 CoRadix test', body: 'Notifications are working on this device ✅', tag: 'coradix-test', link: isAdm ? 'admin.html' : 'dashboard.html' };
  const res = await getMessaging().sendEach(targets.map(t => ({ token: t.token, data, webpush: { headers: { Urgency: 'high' } } })));
  let sent = 0, failed = 0;
  await Promise.all(res.responses.map((r, i) => {
    if (r.success) { sent++; return null; }
    failed++;
    const code = r.error && r.error.code;
    return (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token') ? targets[i].ref.delete().catch(() => {}) : null;
  }));
  return { devices: targets.length, sent, failed };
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


/* ---------------- chat notifications: push a new room / private message to the other people ---------------- */
async function tokensFor(collection, uids) {
  const out = [];
  for (const uid of uids) {
    const snap = await db.collection(collection).doc(uid).collection('devices').get();
    snap.forEach(d => { const t = d.data().token; if (t) out.push({ token: t, ref: d.ref }); });
  }
  return out;
}

async function pushTo({ studentIds, notifyAdmins, senderId, title, body, tag, link, chatKey }) {
  const targets = [];
  const sIds = (studentIds || []).filter(id => id && id !== senderId);
  if (sIds.length) targets.push(...await tokensFor('students', sIds));
  if (notifyAdmins) {
    const admins = await db.collection('admins').get();
    const aIds = admins.docs.map(d => d.id).filter(id => id !== senderId);
    if (aIds.length) targets.push(...await tokensFor('admins', aIds));
  }
  if (!targets.length) return;
  const data = { title: String(title).slice(0, 60), body: String(body || '').slice(0, 120), tag: tag || 'coradix', link: link || 'dashboard.html' };
  if (chatKey) data.chatKey = chatKey;
  const res = await getMessaging().sendEach(targets.map(t => ({ token: t.token, data, webpush: { headers: { Urgency: 'high' } } })));
  // Remove phones that no longer exist so the list stays clean.
  await Promise.all(res.responses.map((r, i) => {
    const code = r.error && r.error.code;
    return (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token')
      ? targets[i].ref.delete().catch(() => {}) : null;
  }));
}

function pushChat(o) {
  return pushTo({ studentIds: o.studentIds, notifyAdmins: o.notifyAdmins, senderId: o.senderId, title: o.title, body: o.body,
                  tag: 'chat-' + o.chatKey, link: 'chat.html#' + o.chatKey, chatKey: o.chatKey });
}

const CHAT_OPTS = { region: 'asia-south2', maxInstances: 10 };

exports.notifyRoomMessage = onDocumentCreated(Object.assign({ document: 'rooms/{roomId}/messages/{msgId}' }, CHAT_OPTS), async (event) => {
  const m = event.data && event.data.data(); if (!m) return;
  const room = await db.collection('rooms').doc(event.params.roomId).get();
  if (!room.exists) return;
  const r = room.data();
  const icon = r.icon ? r.icon + ' ' : '';
  await pushChat({
    studentIds: r.memberIds || [], notifyAdmins: m.role !== 'instructor', senderId: m.senderId,
    title: icon + (r.name || 'Room'), body: (m.senderName || 'Someone') + ': ' + (m.text || ''), chatKey: 'room:' + event.params.roomId
  });
});

exports.notifyDmMessage = onDocumentCreated(Object.assign({ document: 'dms/{dmId}/messages/{msgId}' }, CHAT_OPTS), async (event) => {
  const m = event.data && event.data.data(); if (!m) return;
  const dmId = event.params.dmId;
  if (m.role === 'instructor') {
    await pushChat({ studentIds: [dmId], notifyAdmins: false, senderId: m.senderId, title: 'Instructor (private)', body: m.text || '', chatKey: 'dm:' + dmId });
  } else {
    await pushChat({ studentIds: [], notifyAdmins: true, senderId: m.senderId, title: m.senderName || 'Student', body: m.text || '', chatKey: 'dm:' + dmId });
  }
});


// test papers channel (one per student)
exports.notifyTestMessage = onDocumentCreated(Object.assign({ document: 'tests/{tid}/messages/{msgId}' }, CHAT_OPTS), async (event) => {
  const m = event.data && event.data.data(); if (!m) return;
  const tid = event.params.tid;
  if (m.role === 'instructor') await pushChat({ studentIds: [tid], notifyAdmins: false, senderId: m.senderId, title: '🧪 Test papers', body: m.text || '', chatKey: 'test:' + tid });
  else await pushChat({ studentIds: [], notifyAdmins: true, senderId: m.senderId, title: '🧪 ' + (m.senderName || 'Student'), body: m.text || '', chatKey: 'test:' + tid });
});


/* ---------------- admin notifications: slot requests, cancellations, suggestions, school info ---------------- */
const dayText = d => { try { return new Date(d + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }); } catch (e) { return d || ''; } };
const slotText = s => [dayText(s.date), s.start && s.end ? s.start + '–' + s.end : s.start].filter(Boolean).join(' ');

exports.notifyClassRequest = onDocumentCreated(Object.assign({ document: 'students/{uid}/sessions/{sid}' }, CHAT_OPTS), async (event) => {
  const s = event.data && event.data.data(); if (!s) return;
  if (s.status === 'confirmed') {   // admin confirmed a class straight from the parent's free hours
    await pushTo({ studentIds: [event.params.uid], title: '✅ Class confirmed', body: (s.subject || 'Your class') + ' · ' + slotText(s), tag: 'conf-' + event.params.sid, link: 'dashboard.html' });
    return;
  }
  if (s.status !== 'requested') return;
  await pushTo({ notifyAdmins: true, title: '📅 New class request', body: (s.studentName || 'A student') + ' requested ' + slotText(s),
                 tag: 'req-' + event.params.sid, link: 'admin.html' });
});

exports.notifyClassChange = onDocumentUpdated(Object.assign({ document: 'students/{uid}/sessions/{sid}' }, CHAT_OPTS), async (event) => {
  const b = event.data.before.data(), a = event.data.after.data();
  if (!b || !a || b.status === a.status) return;
  const uid = event.params.uid, sid = event.params.sid;
  if ((a.status === 'cancelled' || a.status === 'postponed') && a.cancelledBy !== 'admin') {
    await pushTo({ notifyAdmins: true, title: a.status === 'cancelled' ? '❌ Class cancelled' : '⏭️ Class postponed',
                   body: (a.studentName || 'A student') + ' · ' + slotText(a) + (a.reason ? ' · ' + a.reason : ''), tag: 'chg-' + sid, link: 'admin.html' });
  } else if (a.status === 'confirmed') {
    await pushTo({ studentIds: [uid], title: '✅ Class confirmed', body: (a.subject || 'Your class') + ' · ' + slotText(a), tag: 'conf-' + sid, link: 'dashboard.html' });
  } else if (a.status === 'declined') {
    await pushTo({ studentIds: [uid], title: 'Class request update', body: 'Your request for ' + slotText(a) + ' could not be confirmed. Please pick another time.', tag: 'conf-' + sid, link: 'dashboard.html' });
  }
});

exports.notifyGroupJoin = onDocumentUpdated(Object.assign({ document: 'availability/{slotId}' }, CHAT_OPTS), async (event) => {
  const b = event.data.before.data() || {}, a = event.data.after.data() || {};
  if (!a.group) return;
  const bj = b.joinedIds || [], aj = a.joinedIds || [];
  const joined = aj.filter(x => !bj.includes(x)), left = bj.filter(x => !aj.includes(x));
  const nm = id => (a.allowedNames && a.allowedNames[id]) || 'A student';
  for (const id of joined) await pushTo({ notifyAdmins: true, title: '👥 Joined group class', body: nm(id) + ' · ' + slotText(a), tag: 'grp-' + event.params.slotId, link: 'admin.html' });
  for (const id of left) await pushTo({ notifyAdmins: true, title: '👋 Left group class', body: nm(id) + ' · ' + slotText(a), tag: 'grp-' + event.params.slotId, link: 'admin.html' });
});

exports.notifySuggestion = onDocumentCreated(Object.assign({ document: 'students/{uid}/suggestions/{sid}' }, CHAT_OPTS), async (event) => {
  const s = event.data && event.data.data(); if (!s) return;
  await pushTo({ notifyAdmins: true, title: '💡 New suggestion', body: (s.studentName || 'A student') + ': ' + (s.text || ''), tag: 'sug-' + event.params.sid, link: 'admin.html' });
});

const SCHOOL_LABEL = { timetable: 'school time table', exam: 'exam dates', portion: 'exam portions', marks: 'school marks', available: 'free hours' };
exports.notifySchoolInfo = onDocumentCreated(Object.assign({ document: 'students/{uid}/school/{docId}' }, CHAT_OPTS), async (event) => {
  const s = event.data && event.data.data(); if (!s) return;
  if (s.by === 'admin') return;   // entries the admin adds himself do not notify the admin
  const st = await db.collection('students').doc(event.params.uid).get();
  const name = (st.exists && st.data().name) || 'A student';
  await pushTo({ notifyAdmins: true, senderId: event.params.uid, title: '🏫 School info updated', body: name + ' added ' + (SCHOOL_LABEL[s.kind] || 'info'),
                 tag: 'school-' + event.params.uid + '-' + s.kind, link: 'admin.html' });
});

exports.notifyMedia = onDocumentCreated(Object.assign({ document: 'students/{uid}/media/{mid}' }, CHAT_OPTS), async (event) => {
  const m = event.data && event.data.data(); if (!m) return;
  if (m.savedBy === 'admin') return;   // the instructor filed it from a chat, no need to notify
  const st = await db.collection('students').doc(event.params.uid).get();
  const name = (st.exists && st.data().name) || 'A student';
  await pushTo({ notifyAdmins: true, senderId: event.params.uid, title: '📷 New photo / file', body: name + ' sent: ' + m.label + (m.subject ? ' · ' + m.subject : ''),
                 tag: 'media-' + event.params.uid + '-' + m.label, link: 'admin.html' });
});

/* ---------------- notice board: push every new notice to all students ---------------- */
exports.notifyNotice = onDocumentCreated(Object.assign({ document: 'notices/{nid}' }, CHAT_OPTS), async (event) => {
  const n = event.data && event.data.data(); if (!n) return;
  const students = await db.collection('students').get();
  const ids = students.docs.map(d => d.id);
  if (!ids.length) return;
  const icon = { Announcement: '📢', Link: '🔗', 'Class update': '🤒', Urgent: '⚠️' }[n.kind] || '📢';
  await pushTo({
    studentIds: ids, senderId: n.senderId,
    title: icon + ' ' + (n.title || 'New notice'),
    body: n.text || n.link || 'Open the notice board',
    tag: 'notice-' + event.params.nid, link: 'chat.html#notice:board', chatKey: 'notice:board'
  });
});


/* ---------------- auto-clean: delete old chat messages + their media (saved copies in student folders are untouched) ---------------- */
async function purgeOld(parents, cutoff, dropEmptyParents) {
  let messages = 0, files = 0;
  for (const p of parents) {
    const col = p.ref.collection('messages'), media = p.ref.collection('mediaData');
    for (;;) {
      const snap = await col.where('createdAt', '<', cutoff).limit(50).get();
      if (snap.empty) break;
      const batch = db.batch();
      snap.forEach(d => {
        const m = d.data();
        if (m.mid && m.mparts) for (let n = 0; n < m.mparts; n++) { batch.delete(media.doc(m.mid + '-' + n)); files++; }
        batch.delete(d.ref); messages++;
      });
      await batch.commit();
    }
    if (dropEmptyParents && (await col.limit(1).get()).empty) await p.ref.delete();
  }
  return { messages, files };
}
async function cleanChats(days) {
  const cutoff = Timestamp.fromMillis(Date.now() - days * 24 * 60 * 60 * 1000);
  const parents = [...(await db.collection('rooms').get()).docs, ...(await db.collection('dms').get()).docs];
  return purgeOld(parents, cutoff, false);
}

// every hour: test-paper chats keep nothing older than 24 hours
exports.cleanTestChats = onSchedule({ schedule: '0 * * * *', timeZone: 'Asia/Kolkata', region: 'asia-south2', maxInstances: 1, timeoutSeconds: 300 }, async () => {
  const cutoff = Timestamp.fromMillis(Date.now() - 24 * 60 * 60 * 1000);
  const r = await purgeOld((await db.collection('tests').get()).docs, cutoff, true);
  if (r.messages) console.log('cleanTestChats', JSON.stringify(r));
});

// every night at 3:30 AM India time; reads the number of days the admin chose in the app (settings/chat)
exports.cleanOldChats = onSchedule({ schedule: '30 3 * * *', timeZone: 'Asia/Kolkata', region: 'asia-south2', maxInstances: 1, timeoutSeconds: 540 }, async () => {
  const s = await db.collection('settings').doc('chat').get();
  const days = s.exists ? Number(s.data().retentionDays) : 0;
  if (![2, 4, 7, 14].includes(days)) return;
  console.log('cleanOldChats', days, JSON.stringify(await cleanChats(days)));
});

// "Clean now" button in the app (admin only)
exports.cleanChatsNow = onCall({ region: 'asia-south2', cors: true, maxInstances: 3, timeoutSeconds: 540 }, async (request) => {
  await requireAdmin(request);
  const days = Number(request.data && request.data.days);
  if (![2, 4, 7, 14].includes(days)) throw new HttpsError('invalid-argument', 'Pick 2, 4, 7 or 14 days.');
  return await cleanChats(days);
});
