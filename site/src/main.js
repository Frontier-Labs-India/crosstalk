(() => {
  for (const b of document.querySelectorAll("[data-copy]")) b.addEventListener("click", async () => {
    const el = document.getElementById(b.dataset.copy);
    try { await navigator.clipboard.writeText(el.textContent); b.textContent = "Copied"; b.classList.add("done"); }
    catch { getSelection().selectAllChildren(el); b.textContent = "Press Ctrl+C"; }
    setTimeout(() => { b.textContent = "Copy"; b.classList.remove("done"); }, 2000);
  });

  // Scenes are authored in their final frame. Only when motion is allowed (the <head> script set .motion) are they
  // armed (steps hidden) and played once on scroll into view; the button skips to the end or replays.
  if (!document.documentElement.classList.contains("motion") || !("IntersectionObserver" in window)) return;
  const timers = new Map();
  const later = (sc, fn, ms) => timers.get(sc).push(setTimeout(fn, ms));

  function arm(sc) {
    for (const t of timers.get(sc) || []) clearTimeout(t);
    timers.set(sc, []);
    sc.classList.remove("armed");
    for (const s of sc.querySelectorAll("[data-at]")) s.classList.remove("on");
    void sc.offsetWidth; // restart CSS animations on replay
    sc.classList.add("armed");
    for (const k of sc.querySelectorAll(".kb")) k.closest(".msg").classList.add("pending");
  }
  function finish(sc) {
    for (const t of timers.get(sc)) clearTimeout(t);
    sc.classList.remove("armed");
    for (const m of sc.querySelectorAll(".pending,.tapping")) m.classList.remove("pending", "tapping");
    for (const s of sc.querySelectorAll("[data-full]")) { s.textContent = s.dataset.full; s.classList.remove("typing"); }
    btn(sc, "Replay");
  }
  function type(s, sc) {
    const full = (s.dataset.full ??= s.textContent);
    s.textContent = ""; s.classList.add("typing");
    let i = 0;
    const tick = () => { s.textContent = full.slice(0, ++i); if (i < full.length) later(sc, tick, 26); else s.classList.remove("typing"); };
    tick();
  }
  function btn(sc, label) {
    const b = sc.querySelector(".replay");
    b.hidden = false; b.textContent = label;
    b.onclick = () => (sc.classList.contains("armed") ? finish(sc) : play(sc));
  }
  function play(sc) {
    arm(sc);
    let end = 0;
    for (const s of sc.querySelectorAll("[data-at]")) {
      const at = +s.dataset.at;
      end = Math.max(end, at);
      later(sc, () => {
        s.classList.add("on");
        if (s.hasAttribute("data-type")) type(s, sc);
        if (s.classList.contains("pending")) {
          later(sc, () => s.classList.add("tapping"), 1300);
          later(sc, () => s.classList.remove("pending", "tapping"), 1650);
        }
      }, at);
    }
    later(sc, () => finish(sc), end + 1500);
    btn(sc, "Skip animation");
  }

  const io = new IntersectionObserver((es) => {
    for (const e of es) if (e.isIntersecting) { io.unobserve(e.target); play(e.target); }
  }, { threshold: 0.35 });
  for (const sc of document.querySelectorAll("[data-scene]")) { arm(sc); io.observe(sc); }
})();
