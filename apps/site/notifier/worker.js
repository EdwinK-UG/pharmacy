/**
 * DawaTill notifier Worker: the smallest thing that can e-mail the owner when a request arrives.
 *
 * WHY it exists: Cloudflare Pages Functions cannot hold a `send_email` binding (the Pages bindings
 * list has none), but a Worker can. The Pages project reaches this Worker through a SERVICE
 * binding named NOTIFIER (private: it is not reachable from the internet through this binding).
 *
 * Create it by pasting this file in the dashboard (docs/hosting/CLOUDFLARE.md, "Marketing site and
 * app.dawatill.app", step 5). It has no imports and no build step.
 *
 * Settings on the Worker:
 *   - binding  send_email  name EMAIL  (optionally with "destination_address" = the owner's address)
 *   - variable NOTIFY_TO    the owner's e-mail address (a verified destination address)
 *   - variable NOTIFY_FROM  a sender on your domain, e.g. requests@dawatill.app
 * If the e-mail fails, the Pages Function has already stored the request in D1, so nothing is lost.
 */
export default {
  async fetch(request, env) {
    if (request.method !== 'POST') return new Response('POST only', { status: 405 });
    let body;
    try {
      body = await request.json();
    } catch {
      return new Response('bad json', { status: 400 });
    }
    const subject = String(body.subject ?? '')
      .slice(0, 200)
      .replace(/[\r\n]+/g, ' ');
    const text = String(body.text ?? '').slice(0, 8000);
    if (!subject || !text) return new Response('missing fields', { status: 400 });
    if (!env.EMAIL || !env.NOTIFY_TO || !env.NOTIFY_FROM) {
      return new Response('notifier not configured', { status: 500 });
    }
    const message = { to: env.NOTIFY_TO, from: env.NOTIFY_FROM, subject, text };
    // Replies go to the pharmacy, if the address looks like an address.
    const replyTo = String(body.replyTo ?? '');
    if (/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(replyTo) && replyTo.length < 255) {
      message.replyTo = replyTo;
    }
    // An optional picture (the pharmacy's logo), already checked by the form handler; small only.
    const a = body.attachment;
    if (
      a &&
      typeof a.content === 'string' &&
      a.content.length < 1500000 &&
      /^image\/(png|jpeg|webp)$/.test(String(a.type))
    ) {
      message.attachments = [
        {
          content: a.content,
          filename: String(a.filename ?? 'logo')
            .replace(/[^A-Za-z0-9._-]/g, '_')
            .slice(0, 80),
          type: a.type,
          disposition: 'attachment',
        },
      ];
    }
    try {
      await env.EMAIL.send(message);
      return new Response('sent', { status: 200 });
    } catch (e) {
      return new Response(`send failed: ${e && e.code ? e.code : 'error'}`, { status: 502 });
    }
  },
};
