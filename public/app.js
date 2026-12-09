let provider;
let contract;
let wattChart = null;

const MAX_ROWS = 10;
const SCAN_WINDOW = 30; // scan lebih dalam saat filter device aktif
const MAX_CHART_POINTS = 15;

let selectedDevice = "ALL";
const seenDevices = new Set();
const wattHistory = []; // { timestamp, deviceId, watt }

function shortHash(h) {
  if (!h || typeof h !== "string") return "-";
  return h.slice(0, 10) + "..." + h.slice(-8);
}

function showError(msg) {
  const el = document.getElementById("chainError");
  el.style.display = "block";
  el.textContent = msg;
}

function clearError() {
  const el = document.getElementById("chainError");
  el.style.display = "none";
  el.textContent = "";
}

function syncDeviceDropdown(deviceId) {
  if (!deviceId || seenDevices.has(deviceId)) return;
  seenDevices.add(deviceId);

  const select = document.getElementById("deviceFilter");
  const option = document.createElement("option");
  option.value = deviceId;
  option.textContent = deviceId;
  select.appendChild(option);
}

function updateLiveBadge(updatedAt) {
  const badge = document.getElementById("liveBadge");
  const text = document.getElementById("liveText");

  if (!updatedAt) {
    badge.className = "badge offline";
    text.textContent = "WAITING";
    return;
  }

  const ageMs = Date.now() - new Date(updatedAt).getTime();
  if (ageMs <= 10000) {
    badge.className = "badge live";
    text.textContent = "LIVE";
  } else {
    badge.className = "badge stale";
    text.textContent = "STALE";
  }
}

function initChart() {
  const canvas = document.getElementById("wattChart");
  if (!canvas || typeof Chart === "undefined") return;

  wattChart = new Chart(canvas.getContext("2d"), {
    type: "line",
    data: {
      labels: [],
      datasets: [
        {
          label: "Power (Watt)",
          data: [],
          borderColor: "#2563eb",
          backgroundColor: "rgba(37, 99, 235, 0.12)",
          borderWidth: 2,
          tension: 0.3,
          fill: true,
          pointRadius: 3
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      plugins: { legend: { display: false } },
      scales: {
        x: { ticks: { maxTicksLimit: 5, font: { size: 11 } }, grid: { display: false } },
        y: { ticks: { font: { size: 11 } }, beginAtZero: true }
      }
    }
  });
}

function pushWattPoint(sensor) {
  if (!sensor || sensor.watt === undefined || !sensor.timestamp) return;
  const exists = wattHistory.some(
    (p) => p.timestamp === sensor.timestamp && p.deviceId === sensor.deviceId
  );
  if (!exists) {
    wattHistory.push({
      timestamp: sensor.timestamp,
      deviceId: sensor.deviceId,
      watt: Number(sensor.watt)
    });
    if (wattHistory.length > 50) wattHistory.shift();
  }
  renderChart();
}

function renderChart() {
  if (!wattChart) return;
  const filtered = wattHistory
    .filter((p) => selectedDevice === "ALL" || p.deviceId === selectedDevice)
    .slice(-MAX_CHART_POINTS);

  wattChart.data.labels = filtered.map((p) =>
    new Date(p.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })
  );
  wattChart.data.datasets[0].data = filtered.map((p) => p.watt);
  wattChart.update();
}

// Delegated event listener untuk semua tombol Copy (contract & hash)
document.addEventListener("click", async (e) => {
  const btn = e.target.closest(".copy-btn");
  if (!btn) return;
  const textToCopy = btn.getAttribute("data-copy");
  if (!textToCopy) return;

  try {
    await navigator.clipboard.writeText(textToCopy);
    const prev = btn.textContent;
    btn.textContent = "Copied!";
    btn.classList.add("copied");
    setTimeout(() => {
      btn.textContent = prev;
      btn.classList.remove("copied");
    }, 1500);
  } catch (err) {
    console.error("Copy failed:", err);
  }
});

document.getElementById("deviceFilter").addEventListener("change", (e) => {
  selectedDevice = e.target.value;
  renderChart();
  refresh();
});

async function init() {
  initChart();

  const info = await fetch("/contract-ui.json").then((r) => r.json());
  if (info.error) {
    showError("Failed to load contract info: " + info.error);
    return;
  }

  document.getElementById("contractAddr").textContent = info.address;
  document.getElementById("copyContractBtn").setAttribute("data-copy", info.address);

  provider = new ethers.providers.JsonRpcProvider("/rpc");
  contract = new ethers.Contract(info.address, info.abi, provider);

  const shownEl = document.getElementById("shownN");
  if (shownEl) shownEl.textContent = String(MAX_ROWS);

  await refresh();
  setInterval(refresh, 3000);
}

async function refresh() {
  try {
    clearError();

    const block = await provider.getBlockNumber();
    document.getElementById("block").innerText = block;

    const countBN = await contract.getCount();
    const count = countBN.toNumber();
    document.getElementById("count").innerText = count;

    // Latest sensor (MQTT, served from server cache)
    const latest = await fetch("/latest-sensor").then((r) => r.json());
    const latestEl = document.getElementById("latestSensor");
    const updEl = document.getElementById("latestUpdatedAt");

    updateLiveBadge(latest.updatedAt);

    if (!latest.latest) {
      latestEl.innerHTML = "<i>No sensor message yet...</i>";
      updEl.textContent = "-";
    } else {
      syncDeviceDropdown(latest.latest.deviceId);
      pushWattPoint(latest.latest);

      latestEl.innerHTML = `
        <div class="watt-hero">
          <div>
            <span class="watt-value">${latest.latest.watt}</span>
            <span class="watt-unit">Watt</span>
          </div>
          <span class="pill">${latest.latest.deviceId}</span>
        </div>
        <div class="muted">
          <b>Sensor Timestamp:</b> ${new Date(latest.latest.timestamp).toLocaleString()}
        </div>
      `;
      updEl.textContent = latest.updatedAt ? new Date(latest.updatedAt).toLocaleTimeString() : "-";
    }

    // Records table
    const tbody = document.getElementById("records");
    tbody.innerHTML = "";

    if (count === 0) {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td colspan="4" class="muted">No on-chain records yet.</td>`;
      tbody.appendChild(tr);
      return;
    }

    const scanDepth = selectedDevice === "ALL" ? MAX_ROWS : SCAN_WINDOW;
    const start = Math.max(0, count - scanDepth);
    let renderedCount = 0;

    for (let i = count - 1; i >= start; i--) {
      const rec = await contract.getRecord(i);
      const deviceId = rec[0];
      const dataHash = rec[1];
      const ts = rec[2].toNumber();

      syncDeviceDropdown(deviceId);

      if (selectedDevice !== "ALL" && deviceId !== selectedDevice) continue;
      if (renderedCount >= MAX_ROWS) continue;

      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td>${i}</td>
        <td><span class="pill">${deviceId}</span></td>
        <td>
          <div class="hash-cell">
            <span title="${dataHash}">${shortHash(dataHash)}</span>
            <button type="button" class="copy-btn" data-copy="${dataHash}">Copy</button>
          </div>
        </td>
        <td>${new Date(ts * 1000).toLocaleString()}</td>
      `;
      tbody.appendChild(tr);
      renderedCount++;
    }

    if (renderedCount === 0) {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td colspan="4" class="muted">No recent on-chain records found for <b>${selectedDevice}</b>.</td>`;
      tbody.appendChild(tr);
    }

    const summaryEl = document.getElementById("tableSummary");
    if (summaryEl) {
      summaryEl.textContent =
        selectedDevice === "ALL"
          ? `Showing last ${renderedCount} records`
          : `Showing ${renderedCount} record(s) for ${selectedDevice}`;
    }
  } catch (err) {
    console.error("Refresh error:", err);
    showError(
      "Failed to read from local blockchain. Make sure Hardhat node is running and contractInfo.json has the latest deployed address."
    );
  }
}

init();
