const logger = require("../utils/logger");
const { runPredictionPipeline } = require("../jobs/scrapingJobs");
const { monitorLiveMatches } = require("../jobs/liveMonitor");
const { collectAndStoreSportsNews } = require("./newsService");
const { getFactorySports } = require("./sportsService");
const { getFreeSummaryToday } = require("../models/predictionModel");
const { getVipSummaryToday } = require("../models/vipModel");
const { getLivePredictions } = require("../models/liveModel");
const {
  getFactorySourcesStatus,
  refreshSourcesHealth,
  getPredictionSourcePolicy,
} = require("./sourceService");
const { getCurrentLiveSignals } = require("./liveSignalService");
const {
  publishQueueDayToProduction,
  isAutoPublishEnabled,
} = require("./productionPublishService");
const {
  isAiEnabled,
  isAgentModeEnabled,
  getAiProviderConfig,
  getAiStatus,
} = require("./aiForecastService");
const { tryAcquireFactoryLock, releaseFactoryLock, instanceId } = require("./factoryLockService");

const factoryState = {
  enabled: true,
  /** Liquidación automática ganado/perdido (cron settle + live). */
  autoSettleEnabled:
    String(process.env.FACTORY_AUTO_SETTLE_ENABLED || "true").toLowerCase() !== "false",
  running: false,
  last_run_started_at: null,
  last_run_finished_at: null,
  last_run_error: null,
  last_run_result: null,
};

async function runFactoryCycleNow(options = {}) {
  const includeNews = options.includeNews === true;
  const force = options.force === true;
  if (!factoryState.enabled && !force) {
    return {
      skipped: true,
      reason: "factory_disabled",
      ...factoryState,
    };
  }
  if (factoryState.running) {
    return {
      skipped: true,
      reason: "factory_busy",
      ...factoryState,
    };
  }

  const lock = await tryAcquireFactoryLock();
  if (!lock.acquired) {
    return {
      skipped: true,
      reason: "factory_locked",
      locked_by: lock.holder,
      instance: instanceId(),
      ...factoryState,
    };
  }

  factoryState.running = true;
  factoryState.last_run_started_at = new Date().toISOString();
  factoryState.last_run_error = null;

  try {
    const sports = getFactorySports();
    const enableSourceHealth = process.env.FACTORY_ENABLE_EXTERNAL_SCRAPERS === "true";
    /** Por defecto false: el live ya corre en su propio cron; duplicarlo aquí satura CPU en VPS pequeños. */
    const includeLiveInCycle = process.env.FACTORY_CYCLE_INCLUDES_LIVE === "true";
    const matchDate =
      typeof options.matchDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(options.matchDate.trim())
        ? options.matchDate.trim()
        : null;

    const latamFootballOnly = options.latamFootballOnly === true;
    const skipLatamFirst =
      String(process.env.FACTORY_SKIP_LATAM_FIRST || "").toLowerCase() === "true";

    /** LATAM primero (secuencial): reserva cupo con BetPlay/MX/Arg antes del volcado EU de soccer/all. */
    let latamPipelineResult = null;
    if (!latamFootballOnly && !skipLatamFirst) {
      try {
        latamPipelineResult = await runPredictionPipeline({
          sport: "football",
          matchDate,
          latamOnly: true,
        });
      } catch (error) {
        logger.warn(`Pipeline LATAM previo falló: ${error.message}`);
      }
    }

    /**
     * Tras un pase LATAM exitoso, NO repetir fútbol global (soccer/all):
     * gastaba el cupo en EU y dejaba fuera clásicos CO (América–Cali, etc.).
     * Opt-in al pase global: FACTORY_FOOTBALL_GLOBAL_PASS=true
     */
    const allowGlobalFootball =
      String(process.env.FACTORY_FOOTBALL_GLOBAL_PASS || "false").toLowerCase() === "true";
    const latamOk =
      latamPipelineResult &&
      !latamPipelineResult.skipped_daily_cap &&
      ((latamPipelineResult.free || 0) + (latamPipelineResult.vip || 0) > 0 ||
        (latamPipelineResult.fixtures_total || 0) > 0);

    const pipelineJobs = latamFootballOnly
      ? [runPredictionPipeline({ sport: "football", matchDate, latamOnly: true })]
      : sports
          .filter((sport) => {
            if (sport !== "football") return true;
            if (skipLatamFirst) return true;
            if (allowGlobalFootball) return true;
            if (latamOk) {
              logger.info(
                "[factory] omitiendo 2º pase football global (LATAM ya cubrió el día; FACTORY_FOOTBALL_GLOBAL_PASS=true para forzar)",
              );
              return false;
            }
            return true;
          })
          .map((sport) => runPredictionPipeline({ sport, matchDate }));

    const [pipelineSettled, news, sourceHealth] = await Promise.all([
      Promise.allSettled(pipelineJobs),
      includeNews ? collectAndStoreSportsNews() : Promise.resolve([]),
      enableSourceHealth ? refreshSourcesHealth("football", 10) : Promise.resolve([]),
    ]);

    let liveCount = 0;
    if (includeLiveInCycle) {
      liveCount = await monitorLiveMatches();
    }

    const pipelineBySport = pipelineSettled
      .filter((r) => r.status === "fulfilled")
      .map((r) => r.value);

    if (latamPipelineResult) {
      pipelineBySport.unshift(latamPipelineResult);
    }

    const pipeline = pipelineBySport.reduce(
      (acc, current) => {
        acc.free += current.free || 0;
        acc.vip += current.vip || 0;
        acc.published_free += current.published_free || 0;
        acc.published_vip += current.published_vip || 0;
        acc.by_sport.push(current);
        return acc;
      },
      { free: 0, vip: 0, published_free: 0, published_vip: 0, by_sport: [] }
    );

    /** Sincroniza cola del día → abet/abetvip (cubre picks previos pendientes de planta). */
    let plantSync = { free: 0, vip: 0 };
    try {
      plantSync = await publishQueueDayToProduction(matchDate);
    } catch (error) {
      logger.warn(`[publish] sync cola → planta: ${error.message}`);
    }

    factoryState.last_run_result = {
      pipeline,
      plant_sync: plantSync,
      auto_publish: isAutoPublishEnabled(),
      ai_enabled: isAiEnabled(),
      ai_agent_mode: isAgentModeEnabled(),
      ai_provider: isAiEnabled() ? getAiProviderConfig().provider : null,
      ...(latamFootballOnly ? { latam_football_only: true } : {}),
      live_alerts_created: liveCount,
      news_stored: news.length,
      source_health_updated: sourceHealth.length,
    };
    factoryState.last_run_finished_at = new Date().toISOString();
    logger.info(
      `Factory cycle OK. planta sync free=+${plantSync.free || 0} vip=+${plantSync.vip || 0} auto_publish=${isAutoPublishEnabled()}`
    );
    return {
      skipped: false,
      ...factoryState,
    };
  } catch (error) {
    factoryState.last_run_error = error.message;
    factoryState.last_run_finished_at = new Date().toISOString();
    logger.error(`Factory cycle falló: ${error.message}`);
    throw error;
  } finally {
    factoryState.running = false;
    await releaseFactoryLock();
  }
}

function setFactoryEnabled(enabled) {
  factoryState.enabled = enabled === true;
  return {
    enabled: factoryState.enabled,
    autoSettleEnabled: factoryState.autoSettleEnabled,
    running: factoryState.running,
  };
}

function setAutoSettleEnabled(enabled) {
  factoryState.autoSettleEnabled = enabled === true;
  return {
    enabled: factoryState.enabled,
    autoSettleEnabled: factoryState.autoSettleEnabled,
    running: factoryState.running,
  };
}

function isAutoSettleEnabled() {
  return factoryState.autoSettleEnabled === true;
}

async function getFactoryStatus() {
  const sinceIso = new Date(Date.now() - 45 * 60 * 1000).toISOString();
  const [free, vip, liveHistory, liveCurrent, sources, sourcePolicy] = await Promise.all([
    getFreeSummaryToday(),
    getVipSummaryToday(),
    getLivePredictions(20, { sinceIso }),
    getCurrentLiveSignals({}),
    getFactorySourcesStatus("football"),
    getPredictionSourcePolicy("football"),
  ]);

  const ai = getAiStatus();
  return {
    ...factoryState,
    auto_settle_enabled: factoryState.autoSettleEnabled,
    auto_publish: isAutoPublishEnabled(),
    ai_enabled: isAiEnabled(),
    ai_agent_mode: isAgentModeEnabled(),
    ai_provider: ai.provider,
    ai_model: ai.model,
    ai_status: ai,
    timezone: process.env.FACTORY_TIMEZONE || "America/Bogota",
    sports: getFactorySports(),
    free_today: free,
    vip_today: vip,
    live_recent_count: liveCurrent.length,
    live_history_recent_count: liveHistory.length,
    sources,
    source_policy: sourcePolicy,
  };
}

module.exports = {
  runFactoryCycleNow,
  getFactoryStatus,
  setFactoryEnabled,
  setAutoSettleEnabled,
  isAutoSettleEnabled,
};
