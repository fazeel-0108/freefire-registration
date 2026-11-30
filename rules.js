/* ==================================================================
   Rules page.

   The rulebook is published data, not page copy: this script reads the
   organiser's current game rules, college conduct expectations, placement
   points, kill points, penalty scale and map rotation from the same backend
   the scoring engine uses, so the page can never disagree with the results.

   The HTML already contains the approved defaults, so the page reads correctly
   even if this request fails or JavaScript is off.
   ================================================================== */

(function () {
  var APPS_SCRIPT_URL =
    "https://script.google.com/macros/s/AKfycbw_-E7L9mE7xGk_Fypf6tnTvAbG4wZu9idrycpawkakihtgKndDMknDLdZnt333T3y-/exec";

  /* ------------------------------ print ------------------------------ */

  var printButton = document.getElementById("printRules");
  if (printButton) {
    printButton.addEventListener("click", function () {
      window.print();
    });
  }

  /* ---------------------------- rendering ---------------------------- */

  function esc(value) {
    return String(value === null || value === undefined ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function ordinal(n) {
    var value = Number(n) || 0;
    if (value === 1) return "1st place — Booyah";
    if (value === 2) return "2nd place";
    if (value === 3) return "3rd place";
    return value + "th place";
  }

  function renderVersion(doc) {
    var node = document.getElementById("rulesVersion");
    if (!node) return;
    var label = "Rules version " + esc(doc.version || "1");
    if (doc.publishedAt) {
      var when = new Date(doc.publishedAt);
      if (!isNaN(when.getTime())) {
        label += " · published " + when.toLocaleDateString("en-IN",
          { day: "numeric", month: "short", year: "numeric" });
      }
    }
    node.textContent = label;
  }

  function renderGameRules(blocks) {
    var host = document.getElementById("gameRules");
    if (!host || !blocks || !blocks.length) return;
    host.innerHTML = blocks.map(function (block) {
      var title = block.title ? "<h3>" + esc(block.title) + "</h3>" : "";
      var items = (block.items || []).map(function (item) {
        return "<li>" + esc(item) + "</li>";
      }).join("");
      return '<article class="rule-block">' + title + "<ul>" + items + "</ul></article>";
    }).join("");
  }

  function renderCollegeRules(blocks) {
    var host = document.getElementById("collegeRules");
    if (!host || !blocks || !blocks.length) return;
    host.innerHTML = blocks.map(function (block, index) {
      var title = block.title
        ? "<h3>" + esc(block.title) + "</h3>"
        : (index === 0 ? "<h3>COLLEGE EVENT CONDUCT AND DISCIPLINE</h3>" : "");
      var items = (block.items || []).map(function (item) {
        return "<li>" + esc(item) + "</li>";
      }).join("");
      return title + "<ol>" + items + "</ol>";
    }).join("");
  }

  function renderPlacement(points) {
    var host = document.getElementById("placementRows");
    if (!host || !points || !points.length) return;
    var rows = "";
    for (var place = 1; place <= 12; place++) {
      var value = Number(points[place - 1]);
      rows += "<tr><td>" + esc(ordinal(place)) + "</td><td>" +
        (isFinite(value) ? value : 0) + "</td></tr>";
    }
    host.innerHTML = rows;
  }

  function renderKillPoints(perKill) {
    var value = document.getElementById("killPointsValue");
    var mult = document.getElementById("killPointsMult");
    var points = Number(perKill);
    if (!isFinite(points) || points < 0) points = 1;
    if (value) value.textContent = String(points);
    if (mult) mult.textContent = String(points);
  }

  function renderPenaltyScale(scale) {
    var host = document.getElementById("penaltyRows");
    if (!host || !scale || !scale.length) return;
    host.innerHTML = scale.map(function (row) {
      return "<tr><td>" + esc(row.type) + "</td><td>" + esc(row.points) +
        "</td><td>" + (row.warning === "YES" ? "Yes" : "No") + "</td></tr>";
    }).join("");
  }

  function renderMaps(maps) {
    var host = document.getElementById("mapRows");
    if (!host || !maps || !maps.length) return;
    host.innerHTML = maps.map(function (match) {
      return "<tr><td>Match " + esc(String(match.id).slice(1)) +
        " (" + esc(match.id) + ")</td><td>" + esc(match.map) + "</td></tr>";
    }).join("");
  }

  function render(doc) {
    renderVersion(doc);
    renderGameRules(doc.game);
    renderCollegeRules(doc.college);
    renderPlacement(doc.scoring && doc.scoring.placementPoints);
    renderKillPoints(doc.scoring && doc.scoring.killPoints);
    renderPenaltyScale(doc.penaltyScale);
    renderMaps(doc.maps);
    var note = document.getElementById("penaltyNote");
    if (note && doc.penaltyNote) note.textContent = doc.penaltyNote;
  }

  /* ------------------------------ fetch ------------------------------ */

  try {
    fetch(APPS_SCRIPT_URL + "?action=rules", { method: "GET" })
      .then(function (response) { return response.json(); })
      .then(function (doc) {
        if (doc && doc.ok) render(doc);
      })
      .catch(function () {
        /* The static approved defaults stay on screen. */
      });
  } catch (ignored) {
    /* Same: the page is already complete without the request. */
  }
})();
