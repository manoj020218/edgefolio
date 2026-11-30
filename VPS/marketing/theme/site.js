// EdgeFolio marketing theme behaviour: scroll reveal, typewriter words, tap-to-reveal cards,
// accordion, hero scan toasts, bottom CTA dock. No libraries; everything degrades to static content.
(function () {
  var root = document.documentElement;
  root.classList.add('js');
  var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Scroll reveal, with a stagger for children marked data-reveal inside the same parent.
  var items = document.querySelectorAll('[data-reveal]');
  if ('IntersectionObserver' in window && !reduce) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (!e.isIntersecting) return;
        e.target.classList.add('in');
        io.unobserve(e.target);
      });
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0.12 });
    items.forEach(function (el) {
      var sibs = el.parentElement ? el.parentElement.querySelectorAll(':scope > [data-reveal]') : [];
      var i = Array.prototype.indexOf.call(sibs, el);
      if (i > 0 && !el.style.getPropertyValue('--d')) el.style.setProperty('--d', Math.min(i, 6) * 0.08 + 's');
      io.observe(el);
    });
  } else {
    items.forEach(function (el) { el.classList.add('in'); });
  }

  // Typewriter: <span class="type" data-words="office|site|shop">office</span>
  document.querySelectorAll('.type[data-words]').forEach(function (el) {
    var words = el.getAttribute('data-words').split('|');
    if (reduce || words.length < 2) return;
    var w = 0, c = words[0].length, deleting = true;
    function tick() {
      var word = words[w];
      if (deleting) {
        c--;
        el.textContent = word.slice(0, c);
        if (c <= 0) { deleting = false; w = (w + 1) % words.length; }
        setTimeout(tick, 45);
      } else {
        word = words[w];
        c++;
        el.textContent = word.slice(0, c);
        if (c >= word.length) { deleting = true; setTimeout(tick, 1700); } else setTimeout(tick, 85);
      }
    }
    setTimeout(tick, 1900);
  });

  // Tap-to-reveal cards.
  document.querySelectorAll('.flip').forEach(function (card) {
    function toggle() {
      var open = card.classList.toggle('open');
      card.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    card.addEventListener('click', toggle);
    card.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
    });
  });

  // Accordion (one open at a time inside the same .acc).
  document.querySelectorAll('.acc-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var item = btn.closest('.acc-item');
      var wasOpen = item.classList.contains('open');
      item.parentElement.querySelectorAll('.acc-item.open').forEach(function (o) {
        o.classList.remove('open');
        o.querySelector('.acc-btn').setAttribute('aria-expanded', 'false');
      });
      if (!wasOpen) { item.classList.add('open'); btn.setAttribute('aria-expanded', 'true'); }
    });
  });

  // Hero toasts appear one after another, like a scan finishing.
  var toasts = document.querySelectorAll('.toast');
  toasts.forEach(function (t, i) {
    setTimeout(function () { t.classList.add('on'); }, reduce ? 0 : 900 + i * 900);
  });

  // Bottom dock: shown once the hero's main button has scrolled away.
  var dock = document.querySelector('.dock');
  var heroCta = document.querySelector('[data-hero-cta]');
  if (dock && heroCta && 'IntersectionObserver' in window) {
    new IntersectionObserver(function (entries) {
      dock.classList.toggle('on', !entries[0].isIntersecting && entries[0].boundingClientRect.top < 0);
    }).observe(heroCta);
  }
})();
