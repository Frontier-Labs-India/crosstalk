// Copy buttons: <button data-copy="id"> copies the text of #id (home page and docs).
for (const b of document.querySelectorAll("[data-copy]")) b.addEventListener("click", async () => {
  const el = document.getElementById(b.dataset.copy);
  try { await navigator.clipboard.writeText(el.textContent); b.textContent = "Copied"; b.classList.add("done"); }
  catch { getSelection().selectAllChildren(el); b.textContent = "Press Ctrl+C"; }
  setTimeout(() => { b.textContent = "Copy"; b.classList.remove("done"); }, 2000);
});
