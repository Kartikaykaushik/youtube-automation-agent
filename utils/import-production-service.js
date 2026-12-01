const crypto = require('crypto');
const fs = require('fs').promises;
const path = require('path');
const { ProvenanceService } = require('./provenance-service');
const { validateYouTubeMetadata } = require('./youtube-metadata-validator');

// Imports a video finished by another tool (for example MoneyPrinterTurbo) from
// one self-contained folder, so it goes through the same review, evidence,
// approval, scheduling, and publishing gates as a generated production.
//
// Folder layout (file names are fixed; nothing else in the folder is read):
//   metadata.json        required: title, description, tags, publishAt,
//                        containsSyntheticMedia; optional: topic, angle, slug,
//                        categoryId, defaultLanguage, privacyStatus, sources, claims
//   final.mp4            required
//   voice.mp3            required narration (or voice.wav / voice.m4a)
//   script.md            required, at least 200 characters
//   captions.srt         optional, uploaded to YouTube as captions
//   thumb_a.png          optional (.png/.jpg); thumb_b offers an A/B choice
//   assets_licenses.md   optional license notes, kept with the production

const MAX_METADATA_BYTES = 1024 * 1024;
const MAX_SCRIPT_BYTES = 2 * 1024 * 1024;
const NARRATION_FILES = ['voice.mp3', 'voice.wav', 'voice.m4a'];
const THUMBNAIL_EXTENSIONS = ['.png', '.jpg', '.jpeg'];

class ImportError extends Error {
  constructor(message, status = 400, code = 'IMPORT_INVALID') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

class ImportProductionService {
  constructor(db, options = {}) {
    this.db = db;
    this.dataRoot = options.dataRoot || path.resolve(__dirname, '..', 'data');
    this.importRoot = options.importRoot ?? process.env.IMPORT_ROOT ?? '';
    this.operator = options.operator || null;
    this.logger = options.logger || null;
    this.provenance = options.provenance || new ProvenanceService(db);
  }

  async importFolder(folder, profile = {}) {
    const source = await this.resolveFolder(folder);
    const metadata = await this.readMetadata(source);
    const slug = this.slug(metadata.slug || path.basename(source));
    const productionId = `prod_import_${slug}`;
    if (await this.db.getProductionBundle(productionId)) {
      throw new ImportError(`This folder was already imported as ${productionId}`, 409, 'IMPORT_EXISTS');
    }

    const video = await this.requireFile(source, 'final.mp4');
    if (!await this.hasMp4Signature(video)) throw new ImportError('final.mp4 is not an MP4 file');
    const narration = await this.firstFile(source, NARRATION_FILES);
    if (!narration) throw new ImportError(`Narration is required: add one of ${NARRATION_FILES.join(', ')}`);
    const scriptFile = await this.requireFile(source, 'script.md', MAX_SCRIPT_BYTES);
    const scriptText = (await fs.readFile(scriptFile, 'utf8')).trim();
    if (scriptText.length < 200) throw new ImportError('script.md must contain the full script (at least 200 characters)');
    const captions = await this.optionalFile(source, 'captions.srt');
    const licenses = await this.optionalFile(source, 'assets_licenses.md');
    const thumbA = await this.firstFile(source, THUMBNAIL_EXTENSIONS.map(ext => `thumb_a${ext}`));
    const thumbB = await this.firstFile(source, THUMBNAIL_EXTENSIONS.map(ext => `thumb_b${ext}`));

    const target = path.join(this.dataRoot, 'imports', productionId);
    await fs.mkdir(target, { recursive: true });
    const copy = async file => {
      if (!file) return null;
      const destination = path.join(target, path.basename(file));
      await fs.copyFile(file, destination);
      return destination;
    };
    const paths = {
      video: await copy(video),
      narration: await copy(narration),
      script: await copy(scriptFile),
      captions: await copy(captions),
      licenses: await copy(licenses),
      thumbA: await copy(thumbA),
      thumbB: await copy(thumbB)
    };

    const captionText = paths.captions ? await fs.readFile(paths.captions, 'utf8') : '';
    const duration = Number(metadata.durationSeconds) > 0
      ? Number(metadata.durationSeconds)
      : this.srtDuration(captionText) || Math.max(30, Math.round(scriptText.split(/\s+/).length / 2.5));
    const now = new Date().toISOString();
    const topic = String(metadata.topic || metadata.title).trim();

    const seo = { ...metadata.seo };
    const production = {
      id: productionId,
      status: 'ready_for_review',
      strategy: {
        topic,
        angle: metadata.angle || null,
        contentType: 'Imported',
        source: 'import',
        slug,
        importFolder: source,
        researchSources: metadata.sources
      },
      script: { title: metadata.seo.title, fullScript: scriptText, claims: metadata.claims, duration },
      thumbnail: paths.thumbA ? { path: paths.thumbA, concept: { source: 'import' } } : {},
      seo,
      assets: {
        finalVideo: { path: paths.video, provider: 'import', simulated: false, duration },
        audio: { path: paths.narration, provider: metadata.voiceProvider || 'import', simulated: false, generatedAt: now },
        captions: paths.captions ? { path: paths.captions, format: 'srt' } : null,
        thumbnail: paths.thumbA ? { path: paths.thumbA, simulated: false, provider: 'import' } : null,
        script: { originalPath: paths.script },
        licenses: paths.licenses ? { path: paths.licenses } : null,
        importedFrom: source
      },
      timeline: { created: now, imported: now, readyForUpload: now },
      scheduledPublishTime: metadata.publishAt,
      priority: 50,
      estimatedDuration: duration,
      privacyStatus: metadata.privacyStatus,
      containsSyntheticMedia: metadata.containsSyntheticMedia
    };

    await this.db.saveContentStrategy({
      topic,
      angle: production.strategy.angle || '',
      targetAudience: profile.target_audience || '',
      contentType: 'Imported',
      keywords: metadata.seo.tags,
      estimatedViews: 0,
      bestPublishTime: metadata.publishAt,
      competitorAnalysis: {}
    });
    await this.db.saveProductionData(production);
    await this.db.saveProductionSnapshot(production);
    production.provenance = await this.provenance.initialize(productionId, production);
    production.scenes = await this.db.replaceProductionScenes(productionId, [{
      id: `scene_${crypto.randomUUID()}`,
      label: 'Imported video',
      scriptText,
      prompt: '',
      duration,
      assetType: 'video',
      assetOrigin: 'imported',
      assetPath: paths.video,
      audioPath: paths.narration,
      narrationProvider: production.assets.audio.provider,
      narrationGeneratedAt: now,
      provider: 'import',
      status: 'ready',
      narrationStatus: 'current',
      locked: true,
      rightsConfirmed: true,
      containsSyntheticMedia: metadata.containsSyntheticMedia
    }]);

    const editorData = { title: metadata.seo.title, privacyStatus: metadata.privacyStatus, publishTime: metadata.publishAt };
    if (paths.thumbA && paths.thumbB) {
      editorData.packagingExperiment = {
        status: 'draft',
        source: 'import',
        titleVariants: [{ label: 'Control', title: metadata.seo.title }],
        thumbnailVariants: [
          { label: 'Thumbnail A', path: paths.thumbA },
          { label: 'Thumbnail B', path: paths.thumbB }
        ],
        createdAt: now
      };
      editorData.selectedTitleVariant = 0;
      editorData.selectedThumbnailVariant = 0;
    }

    const quality = this.operator
      ? await this.operator.runQualityChecks(production, profile)
      : { passed: false, checks: [], blockingFailures: ['quality_checks_unavailable'], score: 0 };
    const reviewStatus = quality.passed ? 'needs_review' : 'needs_attention';
    const bundle = await this.db.saveContentReview(productionId, {
      status: reviewStatus,
      editorData,
      qualityChecks: quality.checks,
      reviewNotes: quality.passed
        ? 'Imported; confirm the factual review and media rights before approval'
        : `Blocking checks failed: ${quality.blockingFailures.join(', ')}`,
      reviewedAt: null
    });
    await this.db.updateProductionStatus(productionId, reviewStatus);
    if (this.operator?.notify) {
      await this.operator.notify({
        type: 'review_required',
        level: quality.passed ? 'info' : 'warning',
        title: quality.passed ? 'Imported video ready for review' : 'Imported video needs attention',
        message: `${metadata.seo.title} was imported from ${path.basename(source)}`,
        data: { contentId: productionId, qualityScore: quality.score }
      });
    }
    this.logger?.info?.(`Imported ${source} as ${productionId}`);
    return { productionId, reviewStatus, quality, bundle };
  }

  async resolveFolder(folder) {
    if (!this.importRoot) {
      throw new ImportError('Set IMPORT_ROOT to the folder that holds finished videos before importing', 503, 'IMPORT_DISABLED');
    }
    const requested = String(folder || '').trim();
    if (!requested || !path.isAbsolute(requested)) throw new ImportError('folder must be an absolute path');
    let root;
    let resolved;
    try {
      root = await fs.realpath(path.resolve(this.importRoot));
      resolved = await fs.realpath(requested);
    } catch (_error) {
      throw new ImportError('The import folder does not exist', 404, 'IMPORT_NOT_FOUND');
    }
    if (!resolved.startsWith(`${root}${path.sep}`)) {
      throw new ImportError('The import folder must be inside IMPORT_ROOT', 403, 'IMPORT_FORBIDDEN');
    }
    const stats = await fs.stat(resolved);
    if (!stats.isDirectory()) throw new ImportError('folder must be a directory');
    return resolved;
  }

  async readMetadata(folder) {
    const file = await this.requireFile(folder, 'metadata.json', MAX_METADATA_BYTES);
    let raw;
    try {
      raw = JSON.parse(await fs.readFile(file, 'utf8'));
    } catch (error) {
      throw new ImportError(`metadata.json is not valid JSON: ${error.message}`);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ImportError('metadata.json must be an object');

    const validation = validateYouTubeMetadata({
      title: raw.title,
      description: raw.description,
      tags: raw.tags,
      categoryId: raw.categoryId,
      defaultLanguage: raw.defaultLanguage,
      defaultAudioLanguage: raw.defaultAudioLanguage || raw.defaultLanguage
    });
    if (validation.errors.length) throw new ImportError(`metadata.json: ${validation.errors.join(' ')}`);
    if (typeof raw.containsSyntheticMedia !== 'boolean') {
      throw new ImportError('metadata.json must set containsSyntheticMedia to true or false');
    }
    const publishAt = new Date(raw.publishAt);
    if (!raw.publishAt || Number.isNaN(publishAt.getTime())) {
      throw new ImportError('metadata.json needs publishAt as an ISO date, for example 2026-12-05T18:00:00+05:30');
    }
    if (publishAt.getTime() <= Date.now()) throw new ImportError('publishAt must be in the future');
    const privacyStatus = raw.privacyStatus || process.env.DEFAULT_PRIVACY_STATUS || 'private';
    if (!['private', 'unlisted', 'public'].includes(privacyStatus)) throw new ImportError('Invalid privacyStatus');
    if (raw.sources !== undefined && !Array.isArray(raw.sources)) throw new ImportError('sources must be an array');
    if (raw.claims !== undefined && !Array.isArray(raw.claims)) throw new ImportError('claims must be an array');

    return {
      seo: validation.value,
      publishAt: publishAt.toISOString(),
      privacyStatus,
      containsSyntheticMedia: raw.containsSyntheticMedia,
      title: validation.value.title,
      topic: raw.topic,
      angle: raw.angle,
      slug: raw.slug,
      voiceProvider: raw.voiceProvider,
      durationSeconds: raw.durationSeconds,
      sources: raw.sources || [],
      claims: raw.claims || []
    };
  }

  async requireFile(folder, name, maxBytes = Infinity) {
    const file = await this.optionalFile(folder, name, maxBytes);
    if (!file) throw new ImportError(`${name} is missing from the import folder`);
    return file;
  }

  async optionalFile(folder, name, maxBytes = Infinity) {
    const file = path.join(folder, name);
    let stats;
    try {
      stats = await fs.lstat(file);
    } catch (_error) {
      return null;
    }
    if (stats.isSymbolicLink() || !stats.isFile()) throw new ImportError(`${name} must be a regular file, not a link or folder`);
    if (stats.size === 0) throw new ImportError(`${name} is empty`);
    if (stats.size > maxBytes) throw new ImportError(`${name} is too large`);
    return file;
  }

  async firstFile(folder, names) {
    for (const name of names) {
      const file = await this.optionalFile(folder, name);
      if (file) return file;
    }
    return null;
  }

  async hasMp4Signature(file) {
    const handle = await fs.open(file, 'r');
    try {
      const buffer = Buffer.alloc(12);
      await handle.read(buffer, 0, 12, 0);
      return buffer.toString('ascii', 4, 8) === 'ftyp';
    } finally {
      await handle.close();
    }
  }

  srtDuration(text) {
    const matches = [...String(text || '').matchAll(/-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/g)];
    const last = matches.at(-1);
    if (!last) return 0;
    const [, h, m, s, ms] = last.map(Number);
    return Math.round(h * 3600 + m * 60 + s + ms / 1000);
  }

  slug(value) {
    const slug = String(value || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
    if (!slug) throw new ImportError('Could not derive a slug from the folder name; set slug in metadata.json');
    return slug;
  }
}

module.exports = { ImportProductionService, ImportError };
