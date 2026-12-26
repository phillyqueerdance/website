import { takeFlyer } from "../flyer-transfer.js";

export async function onRequestGet({ request, env }) {
  const headers = {
    "Cache-Control": "private, no-store",
    "X-Robots-Tag": "noindex, noarchive",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; sandbox"
  };
  const token = new URL(request.url).searchParams.get("token");
  const image = await takeFlyer(env.QDP_DISCOVERY, token);
  if (!image) return new Response(null, { status: 404, headers });
  return new Response(image, { headers: { ...headers, "Content-Type": image.type } });
}
