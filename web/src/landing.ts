import "./tokens.css";
import "./landing.css";

// Respect reduced motion: the hero clip waits for a click instead of autoplaying.
const video = document.querySelector<HTMLVideoElement>(".porch video");
if (video && matchMedia("(prefers-reduced-motion: reduce)").matches) {
  video.removeAttribute("autoplay");
  video.pause();
  video.controls = true;
}

// The memory field: three.js loads only when the section is close to view, so the hero stays fast.
const field = document.getElementById("field");
if (field) {
  const io = new IntersectionObserver(async ([e]) => {
    if (!e.isIntersecting) return;
    io.disconnect();
    const [{ MemoryView }, { SAMPLE_CASES }] = await Promise.all([import("./memoryView"), import("./samples")]);
    const view = new MemoryView(field);
    view.setAutoRotate(!matchMedia("(prefers-reduced-motion: reduce)").matches);
    view.setCases(SAMPLE_CASES);
  }, { rootMargin: "200px" });
  io.observe(field);
}
