// The slot: one job at a time. Yours goes first, and background work waits while you type.
(() => {
  const $ = (id) => document.getElementById(id);
  const slot = $("slot"), fill = $("fill"), what = $("what"), note = $("note"), queue = $("queue"), text = $("text"), answer = $("answer");
  const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const JOBS = [["Updating memory", 5200], ["Naming the chat", 3000], ["Summarizing older messages", 7000]];
  const REPLY = "That went straight in. The background work picks up again where it can, now that the slot is free.";
  let jobs = JOBS.map(([name, ms]) => ({ name, ms, done: 0 }));
  let mine = null, typedAt = -1e9, before = performance.now(), drawn = "";

  text.addEventListener("input", () => { typedAt = performance.now(); });
  $("say").addEventListener("submit", (e) => {
    e.preventDefault();
    if (!text.value.trim() || mine) return;
    mine = { ms: 3200, done: 0 };
    text.value = "";
    answer.textContent = "";
    typedAt = -1e9;
  });

  const show = (name, side, state, share) => {
    what.textContent = name;
    note.textContent = side;
    slot.classList.toggle("is-you", state === "you");
    slot.classList.toggle("is-held", state === "held");
    fill.style.width = `${Math.min(100, share * 100)}%`;
  };
  const waiting = (names) => {
    const key = names.join("|");
    if (key === drawn) return;
    drawn = key;
    queue.replaceChildren(...names.map((n) => Object.assign(document.createElement("li"), { textContent: n })));
  };

  const step = (now) => {
    const dt = Math.min(100, now - before);
    before = now;
    const typing = now - typedAt < 1500 || (document.activeElement === text && text.value !== "");
    if (mine) {
      mine.done += dt;
      const share = mine.done / mine.ms;
      show("Answering you", "you go first", "you", share);
      if (share > 0.25) answer.textContent = REPLY.slice(0, Math.round(((share - 0.25) / 0.75) * REPLY.length));
      waiting(jobs.map((j) => j.name));
      if (share >= 1) { mine = null; answer.textContent = REPLY; }
    } else {
      const job = jobs[0];
      if (!typing) job.done += dt;
      show(job.name, typing ? "paused while you type" : "in the background", typing ? "held" : "", job.done / job.ms);
      waiting(jobs.slice(1).map((j) => j.name));
      if (job.done >= job.ms) { jobs.shift(); if (jobs.length < 2) jobs.push(...JOBS.filter(([n]) => n !== jobs[0]?.name).map(([name, ms]) => ({ name, ms, done: 0 }))); }
    }
    if (calm) setTimeout(() => step(performance.now()), 500);
    else requestAnimationFrame(step);
  };
  step(before);
})();

// The video: YouTube is only contacted once someone asks to play. Without this script, the links open YouTube.
document.getElementById("video").addEventListener("click", (e) => {
  const link = e.target.closest("a[data-at]");
  if (!link || e.ctrlKey || e.metaKey || e.shiftKey) return;
  e.preventDefault();
  const frame = document.createElement("iframe");
  frame.src = `https://www.youtube-nocookie.com/embed/6OYCDMB3IHM?autoplay=1&rel=0&start=${link.dataset.at}`;
  frame.title = "Locus in 1 minute 48 seconds";
  frame.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen";
  frame.referrerPolicy = "strict-origin-when-cross-origin";
  document.getElementById("player").replaceChildren(frame);
  frame.focus();
});
