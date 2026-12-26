(() => {
  "use strict";
  const MAX_BYTES = 6 * 1024 * 1024;

  function scaled(image, limit) {
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, limit / Math.max(image.naturalWidth, image.naturalHeight));
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas;
  }

  async function prepare(file) {
    if (!file.size || /svg/i.test(file.type) || /\.svgz?$/i.test(file.name)) {
      throw new Error("Choose a photo or flyer image.");
    }
    const image = new Image();
    const url = URL.createObjectURL(file);
    try {
      image.src = url;
      await image.decode();
      // Keep supported originals. Convert iPhone HEIC photos and oversized
      // files locally, respecting the orientation applied by the decoder.
      let body = file;
      if (file.size > MAX_BYTES || !/^image\/(jpeg|png|webp|gif)$/i.test(file.type)) {
        const canvas = scaled(image, 3000);
        for (const quality of [.94, .84, .72]) {
          body = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
          if (body && body.size <= MAX_BYTES) break;
        }
        canvas.width = canvas.height = 0;
        if (!body || body.size > MAX_BYTES) throw new Error();
      }
      return { body, preview: scaled(image, 640).toDataURL("image/jpeg", .9) };
    } catch {
      throw new Error("This photo could not be read. Try a smaller JPEG or PNG.");
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  window.QDPUploadFlyer = async (file, title) => {
    const { body, preview } = await prepare(file);
    const response = await fetch("/admin/flyer-upload", {
      method: "POST", body,
      headers: { "X-QDP-Flyer-Title": encodeURIComponent(Array.from(title).slice(0, 120).join("")) }
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || data?.ok !== "yes" || !data.flyerUrl) {
      throw new Error(data?.error || "Upload failed. Check your Admin sign-in and try again.");
    }
    return { source: data.flyerUrl, preview };
  };
})();
