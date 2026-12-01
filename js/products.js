// Product Presenter page logic: per-product tiles with case/bottle pricing
// and a live SUM / VAT 20% / Total summary.

function escAttr(str) {
  const div = document.createElement("div");
  div.textContent = str == null ? "" : String(str);
  return div.innerHTML.replace(/"/g, "&quot;");
}

function formatMoney(n) {
  return "£" + (Math.round(n * 100) / 100).toFixed(2);
}

function casePriceFor(state, id, wholesaler) {
  const p = state.prices[id];
  return (p && p[wholesaler]) || 0;
}

function unitPriceFor(casePrice, caseSize, unit) {
  return unit === "bottle" ? casePrice / caseSize : casePrice;
}

function lineTotal(state, id) {
  const product = window.CATALOG[id];
  const wholesaler = "booker";
  const casePrice = casePriceFor(state, id, wholesaler);
  const unit = state.productsSession.units[id] || "case";
  const qty = state.productsSession.quantities[id] || 0;
  return qty * unitPriceFor(casePrice, product.caseSize, unit);
}

function computeSum(state) {
  let sum = 0;
  window.PRODUCTS_LAYOUT.forEach(function (section) {
    section.items.forEach(function (id) {
      sum += lineTotal(state, id);
    });
  });
  return sum;
}

function priceLabelFor(state, id) {
  const product = window.CATALOG[id];
  const casePrice = casePriceFor(state, id, "booker");
  const unit = state.productsSession.units[id] || "case";
  if (casePrice <= 0) return "Set case price";
  return formatMoney(unitPriceFor(casePrice, product.caseSize, unit)) + (unit === "bottle" ? " / bottle" : " / case");
}

function tileHtml(id, state) {
  const product = window.CATALOG[id];
  const unit = state.productsSession.units[id] || "case";
  const qty = state.productsSession.quantities[id] || 0;
  const priceLabel = priceLabelFor(state, id);

  return (
    '<div class="tile" data-id="' + id + '">' +
      '<img src="' + product.image + '" alt="' + escAttr(product.name) + '" />' +
      '<button class="price-pill" data-action="price" data-id="' + id + '">' + priceLabel + "</button>" +
      '<div class="unit-toggle" data-id="' + id + '">' +
        '<button class="' + (unit === "case" ? "active" : "") + '" data-action="unit" data-unit="case" data-id="' + id + '">Case</button>' +
        '<button class="' + (unit === "bottle" ? "active" : "") + '" data-action="unit" data-unit="bottle" data-id="' + id + '">Bottle</button>' +
      "</div>" +
      '<div class="stepper">' +
        '<button data-action="dec" data-id="' + id + '" ' + (qty <= 0 ? "disabled" : "") + ">−</button>" +
        '<span class="qty">' + qty + "</span>" +
        '<button data-action="inc" data-id="' + id + '">+</button>' +
      "</div>" +
    "</div>"
  );
}

function jumpedItems(topSection, state) {
  const ids = [];
  window.PRODUCTS_LAYOUT.forEach(function (s) {
    if (s === topSection || !s.promoteOnPrice) return;
    s.items.forEach(function (id) {
      if (casePriceFor(state, id, "booker") > 0) ids.push(id);
    });
  });
  return ids;
}

function sectionItemsToRender(section, state) {
  if (section.isTop) return jumpedItems(section, state);
  if (section.promoteOnPrice) {
    return section.items.filter(function (id) { return casePriceFor(state, id, "booker") <= 0; });
  }
  return section.items;
}

function sectionHtml(section, state) {
  const items = sectionItemsToRender(section, state);
  if (items.length === 0) return null;
  const tiles = items.map(function (id) { return tileHtml(id, state); }).join("");
  return (
    '<section class="category"' + (section.isTop ? ' id="instock-section"' : "") + '>' +
      "<h3>" + escAttr(section.label) + "</h3>" +
      '<div class="tile-grid">' + tiles + "</div>" +
    "</section>"
  );
}

function renderSummary(state) {
  const sum = computeSum(state);
  const vat = sum * 0.2;
  const total = sum + vat;
  document.getElementById("sum-value").textContent = formatMoney(sum);
  document.getElementById("vat-value").textContent = formatMoney(vat);
  document.getElementById("total-value").textContent = formatMoney(total);
}

// Full rebuild: only when the layout itself can change (a price moves a tile into/out of the
// In stock box, Reset, first load, cloud-sync refresh). The In stock box scrolls on its own, and
// a rebuilt box starts at its first row, so its scroll position is carried across the rebuild —
// otherwise a background sync refresh would throw the rep back to the top mid-order.
function render() {
  const state = Storage.loadState();
  const oldBox = document.querySelector("#instock-section .tile-grid");
  const boxTop = oldBox ? oldBox.scrollTop : 0;

  document.getElementById("sections").innerHTML = window.PRODUCTS_LAYOUT.map(function (section) {
    return sectionHtml(section, state);
  }).filter(function (html) { return html !== null; }).join("");

  const newBox = document.querySelector("#instock-section .tile-grid");
  if (newBox && boxTop) newBox.scrollTop = boxTop;
  renderSummary(state);
}

// Quantity / Case-Bottle taps: patch just this tile and the totals in place. Rebuilding the list
// here (as render() does) used to reset the In stock box to its first row on every tap.
function updateTile(id) {
  const state = Storage.loadState();
  const tile = document.querySelector('#sections .tile[data-id="' + id + '"]');
  if (!tile) { render(); return; }
  const unit = state.productsSession.units[id] || "case";
  const qty = state.productsSession.quantities[id] || 0;
  tile.querySelector(".qty").textContent = qty;
  tile.querySelector('button[data-action="dec"]').disabled = qty <= 0;
  tile.querySelectorAll('button[data-action="unit"]').forEach(function (b) {
    b.classList.toggle("active", b.dataset.unit === unit);
  });
  tile.querySelector(".price-pill").textContent = priceLabelFor(state, id);
  renderSummary(state);
}

document.addEventListener("DOMContentLoaded", function () {
  render();
  if (window.RangeHero) {
    window.RangeHero.mount(document.getElementById("range-hero"), { onTap: window.RangeHero.focusProduct, cta: "Add it to the order" });
    // Arriving from the Dashboard's banner (index.html -> products.html#RTDCMC).
    if (location.hash === "#" + window.RangeHero.productId) setTimeout(window.RangeHero.focusProduct, 300);
  }

  document.getElementById("sections").addEventListener("click", function (e) {
    const btn = e.target.closest("button");
    if (!btn) return;
    const action = btn.dataset.action;
    const id = btn.dataset.id;

    if (action === "price") {
      const state = Storage.loadState();
      const wholesaler = "booker";
      const product = window.CATALOG[id];
      const current = casePriceFor(state, id, wholesaler);
      const input = prompt("Case price for " + product.name + ":", current > 0 ? current : "");
      if (input === null) return;
      const price = parseFloat(input);
      if (!isNaN(price) && price >= 0) {
        Storage.setPrice(id, wholesaler, price);
        render();
        const tile = document.querySelector('.tile[data-id="' + id + '"]');
        if (tile) tile.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    } else if (action === "unit") {
      Storage.setUnit(id, btn.dataset.unit);
      updateTile(id);
    } else if (action === "inc") {
      const state = Storage.loadState();
      Storage.setQty(id, (state.productsSession.quantities[id] || 0) + 1);
      updateTile(id);
    } else if (action === "dec") {
      const state = Storage.loadState();
      Storage.setQty(id, Math.max(0, (state.productsSession.quantities[id] || 0) - 1));
      updateTile(id);
    }
  });

  document.getElementById("reset-btn").addEventListener("click", function () {
    if (confirm("Start a new client? This will clear all quantities (your saved prices stay).")) {
      Storage.resetProductsSession();
      render();
    }
  });
});
