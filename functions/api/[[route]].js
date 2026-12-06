export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname.replace('/api/', '');

  const json = (data, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  // 1. Admin Login
  if (path === 'login' && request.method === 'POST') {
    const { password } = await request.json();
    if (!env.ADMIN_PASSWORD || password !== env.ADMIN_PASSWORD) {
      return json({ error: 'Invalid admin password' }, 401);
    }
    return json({ token: env.ADMIN_PASSWORD });
  }

  // 2. Create Photobooth Session (Admin Only)
  if (path === 'sessions' && request.method === 'POST') {
    const auth = request.headers.get('Authorization');
    if (auth !== `Bearer ${env.ADMIN_PASSWORD}`) {
      return json({ error: 'Unauthorized' }, 401);
    }

    const { eventName, expirySgt, animation } = await request.json();
    // expirySgt comes as "YYYY-MM-DDTHH:mm" in Singapore Time (+08:00)
    const expiresAt = new Date(`${expirySgt}:00+08:00`).getTime();

    if (isNaN(expiresAt) || expiresAt <= Date.now()) {
      return json({ error: 'Expiry must be a valid future Singapore time.' }, 400);
    }

    const id = crypto.randomUUID().split('-')[0].toUpperCase();
    const sessionData = {
      id,
      eventName: eventName || 'Grand Gala Celebration',
      expirySgt,
      expiresAt,
      animation: animation || 'cascade',
      photos: [],
    };

    // Store in KV (auto-delete from KV 24h after expiry for clean-up)
    const ttlSeconds = Math.max(60, Math.floor((expiresAt - Date.now()) / 1000) + 86400);
    await env.BOOTH_KV.put(`session:${id}`, JSON.stringify(sessionData), {
      expirationTtl: ttlSeconds,
    });

    return json(sessionData);
  }

  // 3. Get Session Info & Photos (Checks SGT Expiry)
  if (path.startsWith('session/') && request.method === 'GET') {
    const id = path.split('/')[1];
    const raw = await env.BOOTH_KV.get(`session:${id}`);
    if (!raw) return json({ error: 'Session not found' }, 404);

    const session = JSON.parse(raw);
    if (Date.now() > session.expiresAt) {
      return json({ error: 'This event session has expired.', expired: true }, 410);
    }

    return json(session);
  }

  // 4. Upload Photo to R2 & Register in KV
  if (path === 'upload' && request.method === 'POST') {
    const formData = await request.formData();
    const sessionId = formData.get('sessionId');
    const guestName = (formData.get('guestName') || 'Honoured Guest').slice(0, 40);
    const file = formData.get('photo');

    if (!sessionId || !file) return json({ error: 'Missing session or photo' }, 400);

    const raw = await env.BOOTH_KV.get(`session:${sessionId}`);
    if (!raw) return json({ error: 'Session not found' }, 404);

    const session = JSON.parse(raw);
    if (Date.now() > session.expiresAt) {
      return json({ error: 'Session expired. Uploads are closed.', expired: true }, 410);
    }

    const photoKey = `${sessionId}/${Date.now()}-${crypto.randomUUID().slice(0, 6)}.jpg`;
    await env.BOOTH_R2.put(photoKey, await file.arrayBuffer(), {
      httpMetadata: { contentType: 'image/jpeg' },
    });

    session.photos.unshift({
      key: photoKey,
      url: `/api/photo/${photoKey}`,
      guestName,
      timestamp: Date.now(),
    });

    const ttlSeconds = Math.max(60, Math.floor((session.expiresAt - Date.now()) / 1000) + 86400);
    await env.BOOTH_KV.put(`session:${sessionId}`, JSON.stringify(session), {
      expirationTtl: ttlSeconds,
    });

    return json({ success: true, url: `/api/photo/${photoKey}` });
  }

  // 5. Serve Photo from R2 (Blocks access once session expires)
  if (path.startsWith('photo/') && request.method === 'GET') {
    const key = path.replace('photo/', '');
    const sessionId = key.split('/')[0];
    const raw = await env.BOOTH_KV.get(`session:${sessionId}`);

    if (!raw) return new Response('Session expired or missing', { status: 410 });
    const session = JSON.parse(raw);
    if (Date.now() > session.expiresAt) {
      return new Response('Session expired', { status: 410 });
    }

    const object = await env.BOOTH_R2.get(key);
    if (!object) return new Response('Photo not found', { status: 404 });

    return new Response(object.body, {
      headers: {
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'public, max-age=3600',
      },
    });
  }

  return json({ error: 'Not Found' }, 404);
}