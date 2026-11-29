import "./tokens.css";
import "./landing.css";

// Respect reduced motion: the hero clip waits for a click instead of autoplaying.
const video = document.querySelector<HTMLVideoElement>(".porch video");
if (video && matchMedia("(prefers-reduced-motion: reduce)").matches) {
  video.removeAttribute("autoplay");
  video.pause();
  video.controls = true;
}
