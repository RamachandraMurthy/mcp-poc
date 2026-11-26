// Feature guide: highlight the section you're reading in the table of contents.
const links = new Map([...document.querySelectorAll(".toc a")].map((a) => [a.getAttribute("href").slice(1), a]));
const visible = new Set();

const observer = new IntersectionObserver(
  (entries) => {
    for (const e of entries) e.isIntersecting ? visible.add(e.target.id) : visible.delete(e.target.id);
    highlight();
  },
  { rootMargin: "-64px 0px -55% 0px" },
);

function highlight() {
  const ids = [...links.keys()];
  // At the very bottom the last section can't reach the top of the screen — pick it anyway
  const atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
  // Otherwise the first section (in page order) that's on screen wins
  const current = atBottom ? ids.at(-1) : ids.find((id) => visible.has(id));
  if (!current) return;
  for (const [id, a] of links) a.classList.toggle("active", id === current);
}
window.addEventListener("scroll", highlight, { passive: true });
for (const id of links.keys()) {
  const section = document.getElementById(id);
  if (section) observer.observe(section);
}

// External links open in a new tab
for (const a of document.querySelectorAll('.doc a[href^="http"]')) {
  a.target = "_blank";
  a.rel = "noopener noreferrer";
}
