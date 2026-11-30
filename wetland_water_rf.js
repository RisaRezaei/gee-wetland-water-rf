/**
 * Wetland Water Mapping with Random Forest (Landsat 5/7/8/9, Sentinel-2, Sentinel-1)
 * ---------------------------------------------------------------------------------
 * Maps open water in a lake or wetland from Landsat Collection 2 (and, from
 * late 2015, Sentinel-2 harmonized to Landsat by NASA HLS) with a Random
 * Forest trained on six reflectance bands and eight spectral water indices,
 * and applies the same model to other years to build a water-area series.
 *
 * Cloud gaps (from 2015)
 *   Months in which clouds hide a pixel from every optical scene are filled
 *   with a second Random Forest on Sentinel-1 radar backscatter (VV, VH),
 *   which sees through clouds. Radar water is limited to low terrain (height
 *   above the nearest drainage, MERIT Hydro), where shadows cannot mimic
 *   water. The map records which source decided each pixel.
 *
 * Mapping
 *   'monthly'  : (default) every month of the season is composited and
 *                classified on its own. A pixel is water if it was water in at
 *                least half of the months in which it was observed, the same
 *                rule as the JRC reference. The map also gives the water
 *                frequency of the season and the mean water probability.
 *   'seasonal' : one median composite of the whole season (version 1.2.0).
 *
 * Training data
 *   'auto'  : samples are labelled from the JRC Global Surface Water monthly
 *             history in CONFIG.trainYears, each month's composite with the
 *             label of that same month, so the model sees Landsat 5, 7 and 8
 *             and the hard cases (shores, seasonal water, dry lake beds). It
 *             runs anywhere without drawing.
 *   'drawn' : draw two point/polygon layers named "water" and "land" with the
 *             geometry tools. Your own samples usually give the best map.
 *
 * Accuracy
 *   1. Hold-out check. The training samples are split by spatial blocks, so
 *      neighbouring samples do not end up on both sides of the split. These
 *      samples are not a probability sample of the map: the numbers describe
 *      the model, not the map.
 *   2. Map accuracy and area. A separate stratified random sample of the map
 *      of CONFIG.assessment.year (strata: mapped land and water), labelled
 *      from the JRC monthly water history of the same months or from your own
 *      labelled points. Reported as overall, user's and producer's accuracy
 *      and an area estimate per class, each with a 95 % confidence interval
 *      (Olofsson et al., 2014), plus quantity and allocation disagreement
 *      (Pontius & Millones, 2011).
 *
 * Coverage
 *   Every year of the series reports the observed (cloud-free) area, its
 *   share of the ROI and the cloud percentage of the season. Years below
 *   CONFIG.minObservedFraction are flagged and left out of the chart, so
 *   missing observations are not read as water loss.
 *
 * How to run
 *   Paste into https://code.earthengine.google.com, edit CONFIG, press Run,
 *   then start the exports from the Tasks tab.
 *
 * Author: Parisa Abbasalizadehrezaei · https://risarezaei.github.io
 * License: MIT · Version 1.4.0
 */

// =============================== CONFIG ===================================
// Two example areas. Lake Urmia is large and mostly cloud-free in summer.
// Loktak Lake (India) is small, partly covered by floating vegetation and
// cloudy in the July-September monsoon, so its coverage check matters.
var EXAMPLES = {
  urmia: ee.Geometry.Rectangle([44.95, 37.05, 46.05, 38.30]),
  loktak: ee.Geometry.Rectangle([93.72, 24.40, 93.90, 24.66])
};

var CONFIG = {
  // Area to map: one of the examples above, a drawn geometry or an asset.
  roi: EXAMPLES.urmia,

  year: 2025,                    // year to classify
  season: ['07-01', '09-30'],    // month-day window of the composite (one calendar year)
  maxSceneCloud: 60,             // skip scenes cloudier than this (%)
  useLandsat7: true,             // L7 has SLC-off gaps after May 2003
  useSentinel2: false,           // add Sentinel-2 from NASA HLS (HLSS30, from Nov 2015); slower on large areas
  mapping: 'monthly',            // 'monthly' (water frequency) or 'seasonal' (v1.2.0)

  trainingSource: 'auto',        // 'auto' or 'drawn'
  trainYears: [1990, 2000, 2010, 2020], // label years for 'auto' (1984-2021)
  samplesPerClass: 1000,         // water and land points each, over all trainYears

  features: ['blue', 'green', 'red', 'nir', 'swir1', 'swir2',      // reflectance
    'NDVI', 'NDWI', 'MNDWI', 'AWEInsh', 'AWEIsh', 'WRI', 'NWI', 'EWI'], // indices
  nTrees: 100,
  trainFraction: 0.7,            // share of blocks used for training; the rest is the hold-out
  blockSize: 2000,               // block edge (m) for the split; 0 splits point by point
  seed: 42,

  // Map accuracy and area estimate (Olofsson et al., 2014).
  assessment: {
    year: 2020,                  // map to assess; 1984-2021 when JRC is the reference
    pointsPerClass: [250, 250],  // stratified random sample: [land, water]
    referencePoints: null        // or a table asset with your own labels (see README)
  },

  // Apply the model to these years and chart the water area ([] to skip).
  seriesYears: [1985, 1990, 1995, 2000, 2005, 2010, 2015, 2020, 2025],
  areaScale: 60,                 // metres; coarser is faster for large lakes
  minObservedFraction: 0.95,     // years with less of the ROI observed are flagged

  // Sentinel-1 radar fills months that clouds hide from all optical scenes.
  sar: {
    use: true,                   // false = optical only (version 1.3.0)
    trainYears: [2016, 2018, 2020], // JRC monthly labels for the radar model (2015-2021)
    maxHand: 15,                 // metres above the nearest drainage; higher ground is never radar water
    speckleRadius: 30            // metres; focal median against speckle
  },

  exportMap: true,
  exportTables: true,
  driveFolder: 'earthengine',
  filePrefix: 'wetland_water_rf'
};
// ==========================================================================

// The composite window must lie within one calendar year (not, for example,
// '11-01' to '02-28'); otherwise every composite would be empty.
if (CONFIG.season[1] < CONFIG.season[0]) {
  throw new Error('CONFIG.season must start and end in the same calendar year.');
}
if (CONFIG.trainingSource === 'auto' &&
    CONFIG.trainYears.some(function (y) { return y < 1984 || y > 2021; })) {
  throw new Error('CONFIG.trainYears must lie in 1984-2021 (the JRC monthly history).');
}
if (CONFIG.mapping !== 'monthly' && CONFIG.mapping !== 'seasonal') {
  throw new Error("CONFIG.mapping must be 'monthly' or 'seasonal'.");
}
if (CONFIG.sar.use && CONFIG.sar.trainYears.some(function (y) { return y < 2015 || y > 2021; })) {
  throw new Error('CONFIG.sar.trainYears must lie in 2015-2021 (Sentinel-1 and the JRC monthly history).');
}
var SAR_START = 2015;            // first year with Sentinel-1 radar
var USE_SAR = CONFIG.sar.use && CONFIG.mapping === 'monthly';

var roi = CONFIG.roi;
var NAMES = ['blue', 'green', 'red', 'nir', 'swir1', 'swir2'];

// ---- Landsat Collection 2 Level-2 surface reflectance -------------------
function prepare(bands) {
  return function (img) {
    var qa = img.select('QA_PIXEL');
    var clear = qa.bitwiseAnd(1).eq(0)            // fill
      .and(qa.bitwiseAnd(1 << 1).eq(0))           // dilated cloud
      .and(qa.bitwiseAnd(1 << 3).eq(0))           // cloud
      .and(qa.bitwiseAnd(1 << 4).eq(0))           // cloud shadow
      .and(img.select('QA_RADSAT').eq(0));        // saturation
    return img.select(bands, NAMES)
      .multiply(0.0000275).add(-0.2).toFloat()
      .updateMask(clear)
      .copyProperties(img, ['system:time_start']);
  };
}

// NASA Harmonized Landsat Sentinel-2 (HLSS30 v2.0): Sentinel-2 surface
// reflectance adjusted to the Landsat 8 OLI bands and resampled to 30 m
// (Claverie et al., 2018). Fmask bits 1-3: cloud, adjacent cloud, shadow.
var HLS = ['B2', 'B3', 'B4', 'B8A', 'B11', 'B12'];
function prepareHls(img) {
  var fm = img.select('Fmask');
  var clear = fm.bitwiseAnd((1 << 1) | (1 << 2) | (1 << 3)).eq(0);
  return img.select(HLS, NAMES).toFloat().updateMask(clear)
    .copyProperties(img, ['system:time_start']);
}
function hlsFlags(img) {
  var fm = img.select('Fmask');
  var valid = img.select('B4').mask().gt(0);
  var cloudy = fm.bitwiseAnd((1 << 1) | (1 << 2) | (1 << 3)).neq(0).and(valid);
  return cloudy.rename('cloudy').addBands(valid.rename('valid')).toUint16();
}

var L57 = ['SR_B1', 'SR_B2', 'SR_B3', 'SR_B4', 'SR_B5', 'SR_B7'];
var L89 = ['SR_B2', 'SR_B3', 'SR_B4', 'SR_B5', 'SR_B6', 'SR_B7'];

// Per scene: 'cloudy' = cloud or cloud shadow, 'valid' = pixel holds data.
function cloudFlags(img) {
  var qa = img.select('QA_PIXEL');
  var valid = qa.bitwiseAnd(1).eq(0);
  var cloudy = qa.bitwiseAnd((1 << 1) | (1 << 3) | (1 << 4)).neq(0).and(valid);
  return cloudy.rename('cloudy').addBands(valid.rename('valid')).toUint16();
}

// Landsat scenes of a date range over the ROI. Composites use the scenes
// below maxSceneCloud; with cloudsOnly = true every scene is returned as
// cloud flags, for the cloud statistics.
function landsatRange(start, end, cloudsOnly) {
  function get(id, bands) {
    var col = ee.ImageCollection(id).filterBounds(roi).filterDate(start, end);
    if (cloudsOnly) return col.map(cloudFlags);
    return col.filter(ee.Filter.lt('CLOUD_COVER', CONFIG.maxSceneCloud))
      .map(prepare(bands));
  }
  var col = get('LANDSAT/LT05/C02/T1_L2', L57)
    .merge(get('LANDSAT/LC08/C02/T1_L2', L89))
    .merge(get('LANDSAT/LC09/C02/T1_L2', L89));
  if (CONFIG.useLandsat7) col = col.merge(get('LANDSAT/LE07/C02/T1_L2', L57));
  if (CONFIG.useSentinel2) {
    var hls = ee.ImageCollection('NASA/HLS/HLSS30/v002').filterBounds(roi).filterDate(start, end);
    col = col.merge(cloudsOnly ? hls.map(hlsFlags)
      : hls.filter(ee.Filter.lt('CLOUD_COVERAGE', CONFIG.maxSceneCloud)).map(prepareHls));
  }
  return col;
}

// Scenes of the whole season.
function landsat(year, cloudsOnly) {
  return landsatRange(ee.Date(year + '-' + CONFIG.season[0]),
    ee.Date(year + '-' + CONFIG.season[1]).advance(1, 'day'), cloudsOnly);
}

// Months of the season. monthWindow gives the dates of one month, with the
// first and last month cut to the season window.
var M0 = parseInt(CONFIG.season[0].slice(0, 2), 10);
var M1 = parseInt(CONFIG.season[1].slice(0, 2), 10);
var MONTHS = [];
for (var mo = M0; mo <= M1; mo++) MONTHS.push(mo);

function pad2(n) { return (n < 10 ? '0' : '') + n; }

function monthWindow(year, m) {
  var first = year + '-' + pad2(m) + '-01';
  var seasonStart = year + '-' + CONFIG.season[0];
  var start = ee.Date(first > seasonStart ? first : seasonStart);
  var next = ee.Date(first).advance(1, 'month');
  var seasonEnd = ee.Date(year + '-' + CONFIG.season[1]).advance(1, 'day');
  return [start, ee.Date(next.millis().min(seasonEnd.millis()))];
}

// ---- Spectral water indices ---------------------------------------------
function addIndices(img) {
  var b = function (n) { return img.select(n); };
  var nd = function (a, c, name) { return img.normalizedDifference([a, c]).rename(name); };
  var awein = b('green').subtract(b('swir1')).multiply(4)
    .subtract(b('nir').multiply(0.25).add(b('swir2').multiply(2.75))).rename('AWEInsh');
  var awei = b('blue').add(b('green').multiply(2.5))
    .subtract(b('nir').add(b('swir1')).multiply(1.5))
    .subtract(b('swir2').multiply(0.25)).rename('AWEIsh');
  var wri = b('green').add(b('red')).divide(b('nir').add(b('swir1'))).rename('WRI');
  var s3 = b('nir').add(b('swir1')).add(b('swir2'));
  var nwi = b('blue').subtract(s3).divide(b('blue').add(s3)).rename('NWI');
  var gns = b('green').add(b('nir')).add(b('swir1'));
  var ewi = b('green').subtract(b('nir')).subtract(b('swir1')).divide(gns).rename('EWI');
  return img.addBands([nd('nir', 'red', 'NDVI'), nd('green', 'nir', 'NDWI'),
    nd('green', 'swir1', 'MNDWI'), awein, awei, wri, nwi, ewi]);
}

// Median composite; a fully masked placeholder if the year has no scenes.
function median(col) {
  var empty = ee.Image.constant([0, 0, 0, 0, 0, 0]).rename(NAMES).updateMask(0);
  return ee.Image(ee.Algorithms.If(col.size().gt(0), col.median(), empty));
}

// Median composite of the whole season (for display and 'seasonal' mapping).
function composite(year) {
  return addIndices(median(landsat(year)).clip(roi));
}

// Median composite of one month of the season.
function monthComposite(year, m) {
  var w = monthWindow(year, m);
  return addIndices(median(landsatRange(w[0], w[1])).clip(roi));
}

// The composites the model is trained on and applied to: one per month, or
// the whole season.
function composites(year) {
  if (CONFIG.mapping === 'seasonal') return [composite(year)];
  return MONTHS.map(function (m) { return monthComposite(year, m); });
}

// ---- Training samples ----------------------------------------------------
// JRC monthly label of one month: 1 water, 0 not water, masked if JRC did
// not observe the pixel.
function jrcMonth(year, m) {
  var w = ee.Image(ee.ImageCollection('JRC/GSW1_4/MonthlyHistory')
    .filter(ee.Filter.eq('year', year)).filter(ee.Filter.eq('month', m)).first())
    .select('water');
  return w.eq(2).rename('reference').toByte().updateMask(w.gt(0));
}

// Labels from the JRC monthly water history for the months of the season:
// water if the pixel was water in at least half of the months in which JRC
// observed it. Pixels JRC never observed in those months stay unlabelled.
// Used for the 'seasonal' training samples and as the reference of the map
// accuracy assessment.
function jrcReference(year) {
  var m0 = parseInt(CONFIG.season[0].slice(0, 2), 10);
  var m1 = parseInt(CONFIG.season[1].slice(0, 2), 10);
  var months = ee.ImageCollection('JRC/GSW1_4/MonthlyHistory')
    .filter(ee.Filter.eq('year', year))
    .filter(ee.Filter.rangeContains('month', m0, m1))
    .map(function (m) { return m.select('water').unmask(0); }); // 0 no data, 1 not water, 2 water
  var waterMonths = months.map(function (m) { return m.eq(2); }).sum();
  var seenMonths = months.map(function (m) { return m.gt(0); }).sum();
  return waterMonths.multiply(2).gte(seenMonths).rename('reference').toByte()
    .updateMask(seenMonths.gt(0));
}

var samples;
if (CONFIG.trainingSource === 'drawn') {
  // Expects "water" and "land" drawn with the geometry tools.
  var asFc = function (x, cls) {
    return ee.FeatureCollection(x).map(function (f) { return f.set('class', cls); });
  };
  // The drawn labels are taken to hold for every composite of CONFIG.year.
  var drawn = asFc(water, 1).merge(asFc(land, 0));
  samples = ee.FeatureCollection(composites(CONFIG.year).map(function (img) {
    return img.select(CONFIG.features).sampleRegions({
      collection: drawn, properties: ['class'], scale: 30, geometries: true, tileScale: 4
    });
  })).flatten();
} else {
  // Each training composite gets the JRC label of its own period: the month
  // ('monthly') or the season ('seasonal'). Four strata per composite, so that
  // the hard cases are sampled too:
  // 1 = water that is almost always water (JRC occurrence >= 90 %),
  // 2 = other water (shores, seasonal water),
  // 3 = land that has been water at some time since 1984 (dry lake bed, shores),
  // 4 = other land. Strata 1 and 2 are labelled water, 3 and 4 land.
  var occurrence = ee.Image('JRC/GSW1_4/GlobalSurfaceWater').select('occurrence').unmask(0);
  var periods = CONFIG.mapping === 'seasonal' ? [0] : MONTHS;
  var perStratum = Math.max(1, Math.round(
    CONFIG.samplesPerClass / 2 / CONFIG.trainYears.length / periods.length));
  var parts = [];
  CONFIG.trainYears.forEach(function (y) {
    periods.forEach(function (m) {
      var img = m ? monthComposite(y, m) : composite(y);
      var ref = m ? jrcMonth(y, m) : jrcReference(y);
      var stratum = ee.Image(4)
        .where(ref.eq(0).and(occurrence.gt(0)), 3)
        .where(ref.eq(1).and(occurrence.lt(90)), 2)
        .where(ref.eq(1).and(occurrence.gte(90)), 1)
        .updateMask(ref.mask()).rename('stratum').toInt();
      parts.push(img.select(CONFIG.features).addBands(stratum).stratifiedSample({
        numPoints: perStratum, classBand: 'stratum', region: roi, scale: 30,
        seed: m ? CONFIG.seed + y * 13 + m : CONFIG.seed + y, geometries: true, tileScale: 4
      }).map(function (f) {
        return f.set({'class': ee.Number(f.get('stratum')).lte(2), year: y, month: m});
      }));
    });
  });
  samples = ee.FeatureCollection(parts).flatten();
}

// ---- Train / hold-out split by spatial blocks ----------------------------
// Each sample takes the random number of the square block it falls in, so
// whole blocks go to training or to the hold-out set.
if (CONFIG.blockSize > 0) {
  samples = ee.Image.random(CONFIG.seed).reduceRegions({
    collection: samples, reducer: ee.Reducer.first().setOutputs(['rand']),
    scale: CONFIG.blockSize, crs: 'EPSG:3857'
  });
} else {
  samples = samples.randomColumn('rand', CONFIG.seed);
}
var training = samples.filter(ee.Filter.lt('rand', CONFIG.trainFraction));
var holdout = samples.filter(ee.Filter.gte('rand', CONFIG.trainFraction));

// The forest returns the share of trees that vote water (0-1); a composite
// is water where at least half of the trees vote water.
var classifier = ee.Classifier.smileRandomForest({
  numberOfTrees: CONFIG.nTrees, seed: CONFIG.seed
}).setOutputMode('PROBABILITY')
  .train({features: training, classProperty: 'class', inputProperties: CONFIG.features});

// ---- Sentinel-1 radar for cloud gaps --------------------------------------
// Monthly median of all Sentinel-1 IW scenes with VV and VH (dB), smoothed
// with a focal median against speckle, plus the VV-VH difference. Open water
// is a smooth surface and returns little energy, so it is dark in both bands.
var SAR_FEATURES = ['VV', 'VH', 'VVminusVH'];
var hand = ee.Image('MERIT/Hydro/v1_0_1').select('hnd');
var lowGround = hand.unmask(0).lte(CONFIG.sar.maxHand);

function sarMonth(year, m) {
  var w = monthWindow(year, m);
  var col = ee.ImageCollection('COPERNICUS/S1_GRD').filterBounds(roi).filterDate(w[0], w[1])
    .filter(ee.Filter.eq('instrumentMode', 'IW'))
    .filter(ee.Filter.listContains('transmitterReceiverPolarisation', 'VV'))
    .filter(ee.Filter.listContains('transmitterReceiverPolarisation', 'VH'))
    .select(['VV', 'VH'])
    .map(function (img) { return img.updateMask(img.select('VV').gt(-30)); }); // scene-edge noise
  var empty = ee.Image.constant([0, 0]).rename(['VV', 'VH']).updateMask(0);
  var med = ee.Image(ee.Algorithms.If(col.size().gt(0), col.median(), empty))
    .focalMedian(CONFIG.sar.speckleRadius, 'circle', 'meters');
  return med.addBands(med.select('VV').subtract(med.select('VH')).rename('VVminusVH'))
    .clip(roi);
}

var sarClassifier = null;
var sarHoldout = null;
if (USE_SAR) {
  // Same four strata and JRC monthly labels as the optical model, on the
  // radar composite of the same month.
  var occ = ee.Image('JRC/GSW1_4/GlobalSurfaceWater').select('occurrence').unmask(0);
  var sarPer = Math.max(1, Math.round(
    CONFIG.samplesPerClass / 2 / CONFIG.sar.trainYears.length / MONTHS.length));
  var sarParts = [];
  CONFIG.sar.trainYears.forEach(function (y) {
    MONTHS.forEach(function (m) {
      var ref = jrcMonth(y, m);
      var stratum = ee.Image(4)
        .where(ref.eq(0).and(occ.gt(0)), 3)
        .where(ref.eq(1).and(occ.lt(90)), 2)
        .where(ref.eq(1).and(occ.gte(90)), 1)
        .updateMask(ref.mask()).rename('stratum').toInt();
      sarParts.push(sarMonth(y, m).addBands(stratum).updateMask(lowGround).stratifiedSample({
        numPoints: sarPer, classBand: 'stratum', region: roi, scale: 30,
        seed: CONFIG.seed + 7 * y + m, geometries: true, tileScale: 4
      }).map(function (f) {
        return f.set('class', ee.Number(f.get('stratum')).lte(2));
      }));
    });
  });
  var sarSamples = ee.FeatureCollection(sarParts).flatten();
  sarSamples = CONFIG.blockSize > 0
    ? ee.Image.random(CONFIG.seed).reduceRegions({
        collection: sarSamples, reducer: ee.Reducer.first().setOutputs(['rand']),
        scale: CONFIG.blockSize, crs: 'EPSG:3857'})
    : sarSamples.randomColumn('rand', CONFIG.seed);
  sarClassifier = ee.Classifier.smileRandomForest({
    numberOfTrees: CONFIG.nTrees, seed: CONFIG.seed
  }).setOutputMode('PROBABILITY').train({
    features: sarSamples.filter(ee.Filter.lt('rand', CONFIG.trainFraction)),
    classProperty: 'class', inputProperties: SAR_FEATURES
  });
  sarHoldout = sarSamples.filter(ee.Filter.gte('rand', CONFIG.trainFraction));
}

// Water map of one year. Bands:
//   water             1 = water, 0 = not water (masked where never observed)
//   water_frequency   share of the observed months that were water
//   water_probability mean share of trees voting water over those months
// A pixel is water if it was water in at least half of its observed months,
// the same rule as the JRC reference (jrcReference). With 'seasonal' there
// is one composite, so frequency is 0 or 1.
// From 2015, a month that no optical scene saw clear is taken from the
// Sentinel-1 model (above the maxHand terrain limit, radar never maps water).
//   radar_months      number of observed months decided by radar
function classifyYear(year) {
  var useSar = USE_SAR && year >= SAR_START;
  var imgs = composites(year).map(function (img, i) {
    var p = img.select(CONFIG.features).classify(classifier).rename('p');
    var opt = p.gte(0.5).rename('w').addBands(p).addBands(ee.Image(0).rename('radar'))
      .updateMask(p.mask()).toFloat();
    if (!useSar) return opt;
    // Radar is classified only where no optical scene saw the pixel this month.
    var s = sarMonth(year, MONTHS[i]).updateMask(p.mask().not());
    var ps = s.select(SAR_FEATURES).classify(sarClassifier).multiply(lowGround).rename('p');
    var rad = ps.gte(0.5).rename('w').addBands(ps).addBands(ee.Image(1).rename('radar'))
      .updateMask(s.select('VV').mask()).toFloat();
    return ee.ImageCollection([rad, opt]).mosaic().toFloat(); // optical wins where it saw the pixel
  });
  var col = ee.ImageCollection(imgs);
  var observed = col.select('w').count();
  var waterMonths = col.select('w').sum();
  return waterMonths.multiply(2).gte(observed).rename('water').toByte()
    .addBands(waterMonths.divide(observed).rename('water_frequency'))
    .addBands(col.select('p').mean().rename('water_probability'))
    .addBands(col.select('radar').sum().rename('radar_months'))
    .updateMask(observed.gt(0));
}

// ---- 1) Hold-out check ---------------------------------------------------
var cm = holdout.classify(classifier).map(function (f) {
  return f.set('predicted', ee.Number(f.get('classification')).gte(0.5));
}).errorMatrix('class', 'predicted', [0, 1]);
print('1) HOLD-OUT CHECK: training-type samples, split by ' +
  (CONFIG.blockSize > 0 ? CONFIG.blockSize + ' m blocks' : 'point') +
  '. Describes the model, not the map.');
print('Samples (training / hold-out)', training.size(), holdout.size());
print('Confusion matrix (rows = reference, cols = predicted; 0 = land, 1 = water)', cm);
print('Overall accuracy', cm.accuracy());
print("Producer's accuracy [land, water]", cm.producersAccuracy());
print("User's accuracy [land, water]", cm.consumersAccuracy());
print('Kappa (for comparison only; see the disagreement measures in part 2)', cm.kappa());
if (USE_SAR) {
  var cmSar = sarHoldout.classify(sarClassifier).map(function (f) {
    return f.set('predicted', ee.Number(f.get('classification')).gte(0.5));
  }).errorMatrix('class', 'predicted', [0, 1]);
  print('Radar model (Sentinel-1, used for cloud gaps from ' + SAR_START + '): hold-out overall accuracy',
    cmSar.accuracy(), "producer's [land, water]", cmSar.producersAccuracy(),
    "user's [land, water]", cmSar.consumersAccuracy());
}

// ---- Variable importance -------------------------------------------------
var importance = ee.Dictionary(ee.Dictionary(classifier.explain()).get('importance'));
print(ui.Chart.array.values({
  array: importance.values(CONFIG.features), axis: 0, xLabels: CONFIG.features
}).setChartType('ColumnChart').setOptions({
  title: 'Random Forest variable importance', legend: {position: 'none'},
  colors: ['1e88e5'], vAxis: {title: 'Importance'}
}));

// ---- Areas and coverage --------------------------------------------------
var pixelKm2 = ee.Image.pixelArea().divide(1e6);

function roundTo(x, digits) {
  var k = Math.pow(10, digits);
  return ee.Number(x).multiply(k).round().divide(k);
}

// Water area, observed (cloud-free) area and the observed share of the ROI.
function areaStats(map) {
  var cls = map.select('water');
  var radar = map.select('radar_months');
  var s = ee.Image.cat(
    pixelKm2.updateMask(cls.eq(1)).rename('water_km2'),
    pixelKm2.updateMask(cls.mask()).rename('observed_km2'),
    pixelKm2.updateMask(radar.gt(0)).rename('radar_km2'),
    pixelKm2.rename('roi_km2')
  ).reduceRegion({
    reducer: ee.Reducer.sum(), geometry: roi, scale: CONFIG.areaScale,
    maxPixels: 1e13, tileScale: 4
  });
  var frac = ee.Number(s.get('observed_km2')).divide(s.get('roi_km2'));
  return ee.Dictionary({
    water_km2: roundTo(s.get('water_km2'), 2),
    observed_km2: roundTo(s.get('observed_km2'), 2),
    observed_frac: roundTo(frac, 4),
    radar_km2: roundTo(s.get('radar_km2'), 2),
    low_coverage: frac.lt(CONFIG.minObservedFraction)
  });
}

// Cloud and cloud-shadow share (%) of all observations of the ROI in the
// season, counting every scene (also those skipped by maxSceneCloud).
// Empty (null) when the season has no scene at all.
function cloudPct(year) {
  var flags = landsat(year, true);
  var counts = ee.Image(ee.Algorithms.If(flags.size().gt(0), flags.sum(),
    ee.Image.constant([0, 0]).rename(['cloudy', 'valid'])))
    .reduceRegion({
      reducer: ee.Reducer.sum(), geometry: roi, scale: CONFIG.areaScale,
      maxPixels: 1e13, tileScale: 4
    });
  var valid = ee.Number(counts.get('valid'));
  return ee.Algorithms.If(valid.gt(0),
    roundTo(ee.Number(counts.get('cloudy')).divide(valid).multiply(100), 1), null);
}

// ---- Classification of the target year ----------------------------------
var image = composite(CONFIG.year);
var classified = classifyYear(CONFIG.year);
var target = areaStats(classified);
print('Water area ' + CONFIG.year + ' (km²)', target.get('water_km2'));
print('Share of the ROI observed in ' + CONFIG.year, target.get('observed_frac'));
print('Area with at least one month filled by radar in ' + CONFIG.year + ' (km²)', target.get('radar_km2'));
print('Cloud and cloud-shadow share of all observations in ' + CONFIG.year + ' (%)',
  cloudPct(CONFIG.year));

// ---- 2) Map accuracy and area (Olofsson et al., 2014) --------------------
var ASSESS = CONFIG.assessment;
var useJrc = !ASSESS.referencePoints && ASSESS.year <= 2021;
var hasReference = useJrc || !!ASSESS.referencePoints;
var assessMap = classifyYear(ASSESS.year).select(['water'], ['map']);

var reference = useJrc ? jrcReference(ASSESS.year) : null;
var strata = useJrc ? assessMap.updateMask(reference.mask()) : assessMap;

// Stratified random sample: fixed number of points in mapped land and water.
var points;
if (ASSESS.referencePoints) {
  // Your labels: a table with a 'reference' property (0 = land, 1 = water)
  // at the points of an earlier stratified sample of this same map.
  points = strata.sampleRegions({
    collection: ee.FeatureCollection(ASSESS.referencePoints),
    properties: ['reference'], scale: 30, geometries: true
  });
} else {
  points = (useJrc ? strata.addBands(reference) : strata).stratifiedSample({
    numPoints: ASSESS.pointsPerClass[1], classBand: 'map', classValues: [0, 1],
    classPoints: ASSESS.pointsPerClass, region: roi, scale: 30,
    seed: CONFIG.seed + 1, geometries: true, tileScale: 4
  });
}
points = points.map(function (f) {
  var xy = f.geometry().coordinates();
  return f.set({lon: xy.get(0), lat: xy.get(1)});
});

// Mapped area of each class inside the sampling frame (the stratum sizes).
var frame = ee.Image.cat(
  pixelKm2.updateMask(strata.eq(0)).rename('land'),
  pixelKm2.updateMask(strata.eq(1)).rename('water'),
  pixelKm2.rename('roi')
).reduceRegion({
  reducer: ee.Reducer.sum(), geometry: roi, scale: 30, maxPixels: 1e13, tileScale: 4
});

// Stratified estimators for two classes (Olofsson et al., 2014).
// n: point counts, rows = map class, columns = reference class.
// mapped: mapped area (km²) of each class.
function olofsson(n, mapped) {
  var K = [0, 1];
  var total = mapped[0].add(mapped[1]);
  var W = K.map(function (i) { return mapped[i].divide(total); });      // stratum weights
  var cnt = function (i, j) { return ee.Number(n.get([i, j])); };
  var ni = K.map(function (i) { return cnt(i, 0).add(cnt(i, 1)); });   // points per stratum
  var f = function (i, j) { return cnt(i, j).divide(ni[i].max(1)); };   // n_ij / n_i.
  var v = function (i, j) {                                            // f (1 - f) / (n_i. - 1)
    return f(i, j).multiply(ee.Number(1).subtract(f(i, j))).divide(ni[i].subtract(1).max(1));
  };
  var p = function (i, j) { return W[i].multiply(f(i, j)); };           // area proportions
  var pRef = K.map(function (j) { return p(0, j).add(p(1, j)); });      // reference proportions

  var classes = K.map(function (j) {
    var o = 1 - j;
    var pa = p(j, j).divide(pRef[j].max(1e-12));
    var refArea = total.multiply(pRef[j]);
    // Variance of producer's accuracy (Olofsson et al., 2014, eq. 7).
    var varPa = mapped[j].pow(2).multiply(ee.Number(1).subtract(pa).pow(2)).multiply(v(j, j))
      .add(pa.pow(2).multiply(mapped[o].pow(2)).multiply(v(o, j)))
      .divide(refArea.pow(2).max(1e-12));
    var seArea = W[0].pow(2).multiply(v(0, j)).add(W[1].pow(2).multiply(v(1, j)))
      .sqrt().multiply(total);
    return ee.Feature(null, {
      'class': ['land', 'water'][j],
      mapped_km2: roundTo(mapped[j], 2),
      adjusted_km2: roundTo(refArea, 2),
      adjusted_ci95_km2: roundTo(seArea.multiply(1.96), 2),
      users_accuracy: roundTo(f(j, j), 4),
      users_ci95: roundTo(v(j, j).sqrt().multiply(1.96), 4),
      producers_accuracy: roundTo(pa, 4),
      producers_ci95: roundTo(varPa.sqrt().multiply(1.96), 4),
      n_points: ni[j]
    });
  });

  var oa = p(0, 0).add(p(1, 1));
  var seOa = W[0].pow(2).multiply(v(0, 0)).add(W[1].pow(2).multiply(v(1, 1))).sqrt();
  // Pontius & Millones (2011): 1 - overall accuracy = quantity + allocation.
  var quantity = ee.Number(0);
  var allocation = ee.Number(0);
  K.forEach(function (g) {
    quantity = quantity.add(pRef[g].subtract(W[g]).abs());
    allocation = allocation.add(
      W[g].subtract(p(g, g)).min(pRef[g].subtract(p(g, g))).multiply(2));
  });
  return {
    classes: ee.FeatureCollection(classes),
    overall: ee.Dictionary({
      overall_accuracy: roundTo(oa, 4),
      overall_ci95: roundTo(seOa.multiply(1.96), 4),
      quantity_disagreement: roundTo(quantity.divide(2), 4),
      allocation_disagreement: roundTo(allocation.divide(2), 4),
      frame_km2: roundTo(total, 2)
    })
  };
}

var mapAccuracy = null;
if (hasReference) {
  var n = points.errorMatrix('map', 'reference', [0, 1]).array();
  var mapped = [ee.Number(frame.get('land')), ee.Number(frame.get('water'))];
  var est = olofsson(n, mapped);
  var overall = est.overall.set('frame_share_of_roi',
    roundTo(mapped[0].add(mapped[1]).divide(frame.get('roi')), 4));
  mapAccuracy = est.classes.merge(ee.FeatureCollection([ee.Feature(null, overall).set({
    'class': 'overall', map_year: ASSESS.year,
    reference: useJrc ? 'JRC monthly history' : 'user labels'
  })]));

  print('2) MAP ACCURACY AND AREA, ' + ASSESS.year + ' map. Stratified random sample, ' +
    'reference: ' + (useJrc ? 'JRC monthly water history' : 'your labels') +
    '. Area-weighted estimates with 95 % confidence intervals (Olofsson et al., 2014).');
  print(ui.Chart.feature.byFeature(est.classes, 'class', [
    'mapped_km2', 'adjusted_km2', 'adjusted_ci95_km2', 'users_accuracy', 'users_ci95',
    'producers_accuracy', 'producers_ci95', 'n_points'
  ]).setChartType('Table'));
  print('Overall accuracy, quantity and allocation disagreement (Pontius & Millones, 2011)', overall);
} else {
  print('2) MAP ACCURACY: JRC monthly history ends in 2021. Label the exported ' +
    'validation points and set CONFIG.assessment.referencePoints (see README).');
}

// ---- Map -----------------------------------------------------------------
Map.centerObject(roi);
Map.addLayer(image, {bands: ['swir1', 'nir', 'green'], min: 0, max: 0.35}, 'Composite (SWIR1-NIR-G)');
Map.addLayer(classified.select('water_probability'),
  {min: 0, max: 1, palette: ['ffffff', 'b3e5fc', '1e88e5', '0d47a1']},
  'Water probability ' + CONFIG.year, false);
if (CONFIG.mapping === 'monthly') {
  Map.addLayer(classified.select('water_frequency').updateMask(classified.select('water_frequency').gt(0)),
    {min: 0, max: 1, palette: ['ffe082', '4dd0e1', '1565c0']},
    'Water frequency ' + CONFIG.year + ' (share of observed months)', false);
}
if (USE_SAR && CONFIG.year >= SAR_START) {
  Map.addLayer(classified.select('radar_months').selfMask(), {min: 1, max: MONTHS.length,
    palette: ['f8bbd0', 'c2185b']}, 'Months decided by radar ' + CONFIG.year, false);
}
Map.addLayer(classified.select('water').selfMask(), {palette: ['1e88e5']}, 'Water ' + CONFIG.year);
Map.addLayer(samples.filter(ee.Filter.eq('class', 1)), {color: '00e5ff'}, 'Water samples', false);
Map.addLayer(samples.filter(ee.Filter.eq('class', 0)), {color: 'ffb300'}, 'Land samples', false);
Map.addLayer(points, {color: 'ff1744'}, 'Assessment points ' + ASSESS.year, false);

// ---- Water-area time series with coverage --------------------------------
var series = ee.FeatureCollection(CONFIG.seriesYears.map(function (y) {
  var stats = areaStats(classifyYear(y));
  return ee.Feature(null, stats).set({year: y, n_scenes: landsat(y).size(), cloud_pct: cloudPct(y)});
}));

if (CONFIG.seriesYears.length) {
  var pct = Math.round(CONFIG.minObservedFraction * 100);
  print(ui.Chart.feature.byFeature(series.filter(ee.Filter.eq('low_coverage', 0)),
    'year', ['water_km2']).setChartType('LineChart').setOptions({
      title: 'Open-water area (' + CONFIG.season.join(' to ') + ', ' + CONFIG.mapping +
        ' mapping, years with ≥ ' +
        pct + ' % of the ROI observed)',
      hAxis: {title: 'Year', format: '####'}, vAxis: {title: 'km²'},
      pointSize: 5, lineWidth: 2, colors: ['1e88e5'], legend: {position: 'none'}
    }));
  print('Years left out of the chart (less than ' + pct + ' % of the ROI observed)',
    series.filter(ee.Filter.eq('low_coverage', 1)).aggregate_array('year'));
  print(ui.Chart.feature.byFeature(series, 'year',
    ['water_km2', 'observed_km2', 'observed_frac', 'radar_km2', 'cloud_pct', 'n_scenes', 'low_coverage'])
    .setChartType('Table'));
}

// ---- Exports -------------------------------------------------------------
if (CONFIG.exportMap) {
  // Band 1: water (1) / not water (0); band 2: water frequency and band 3:
  // water probability, both in % (0-100); band 4: months decided by radar.
  // 255 = never observed.
  Export.image.toDrive({
    image: classified.select('water').addBands(
      classified.select(['water_frequency', 'water_probability']).multiply(100).round())
      .addBands(classified.select('radar_months'))
      .unmask(255).toByte(),
    description: CONFIG.filePrefix + '_' + CONFIG.year,
    folder: CONFIG.driveFolder, region: roi, scale: 30, maxPixels: 1e13
  });
}
if (CONFIG.exportTables) {
  var holdoutTable = ee.FeatureCollection([ee.Feature(null, {
    overall_accuracy: cm.accuracy(), kappa: cm.kappa(),
    producers_land: cm.producersAccuracy().get([0, 0]),
    producers_water: cm.producersAccuracy().get([1, 0]),
    users_land: cm.consumersAccuracy().get([0, 0]),
    users_water: cm.consumersAccuracy().get([0, 1]),
    n_training: training.size(), n_holdout: holdout.size(),
    block_size_m: CONFIG.blockSize
  }).set(importance)]);
  Export.table.toDrive({collection: holdoutTable, description: CONFIG.filePrefix + '_holdout',
    folder: CONFIG.driveFolder, fileFormat: 'CSV'});

  if (mapAccuracy) {
    Export.table.toDrive({collection: mapAccuracy,
      description: CONFIG.filePrefix + '_map_accuracy',
      folder: CONFIG.driveFolder, fileFormat: 'CSV', selectors: ['class', 'mapped_km2',
        'adjusted_km2', 'adjusted_ci95_km2', 'users_accuracy', 'users_ci95',
        'producers_accuracy', 'producers_ci95', 'n_points', 'overall_accuracy',
        'overall_ci95', 'quantity_disagreement', 'allocation_disagreement',
        'frame_km2', 'frame_share_of_roi', 'map_year', 'reference']});
  }
  Export.table.toDrive({collection: points,
    description: CONFIG.filePrefix + '_assessment_points_' + ASSESS.year,
    folder: CONFIG.driveFolder, fileFormat: 'CSV',
    selectors: hasReference ? ['lon', 'lat', 'map', 'reference'] : ['lon', 'lat', 'map']});

  if (CONFIG.seriesYears.length) {
    Export.table.toDrive({collection: series, description: CONFIG.filePrefix + '_area_series',
      folder: CONFIG.driveFolder, fileFormat: 'CSV', selectors: ['year', 'water_km2',
        'observed_km2', 'observed_frac', 'radar_km2', 'cloud_pct', 'low_coverage', 'n_scenes']});
  }
}
