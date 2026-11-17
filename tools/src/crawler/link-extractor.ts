import { Page } from 'playwright';

const IGNORED_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.svg',
  '.webp',
  '.ico',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.7z',
  '.mp4',
  '.mp3',
  '.wav',
  '.avi',
  '.mov',
  '.css',
  '.js',
  '.json',
  '.xml',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot'
]);

const TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'fbclid',
  'gclid',
  '_ga',
  '_gl',
  'mc_eid',
  'mc_cid'
]);

/**
 * Normalise une URL pour éviter les doublons dus au hash, slash de fin ou tags de tracking
 */
export function normalizeUrl(rawUrl: string, baseUrl?: string): string | null {
  try {
    let urlToParse = rawUrl.trim();
    if (!urlToParse) {
      return null;
    }

    // Si aucune baseUrl n'est fournie et que la chaîne n'a pas de protocole explicite,
    // inférer http:// pour localhost/IP et https:// pour les noms d'hôtes standards.
    if (!baseUrl) {
      if (
        urlToParse.startsWith('localhost') ||
        urlToParse.startsWith('127.0.0.1') ||
        urlToParse.startsWith('0.0.0.0') ||
        urlToParse.startsWith('::1')
      ) {
        urlToParse = `http://${urlToParse}`;
      } else if (
        !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(urlToParse) &&
        !urlToParse.startsWith('/') &&
        !urlToParse.startsWith('.')
      ) {
        urlToParse = `https://${urlToParse}`;
      }
    }

    const parsed = new URL(urlToParse, baseUrl);

    // Uniquement http, https et file
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'file:') {
      return null;
    }

    // Supprimer le hash
    parsed.hash = '';

    // Supprimer les paramètres de tracking
    const keysToDelete: string[] = [];
    parsed.searchParams.forEach((_, key) => {
      if (TRACKING_PARAMS.has(key.toLowerCase()) || key.startsWith('utm_')) {
        keysToDelete.push(key);
      }
    });
    for (const key of keysToDelete) {
      parsed.searchParams.delete(key);
    }

    // Normaliser le chemin (enlever le trailing slash sauf pour la racine)
    if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
      parsed.pathname = parsed.pathname.slice(0, -1);
    }

    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Détermine si une URL est éligible à l'exploration
 */
export function isValidCrawlTarget(
  targetUrl: string,
  startOrigin: string,
  options?: {
    sameOrigin?: boolean;
    allowedPatterns?: string[];
    disallowedPatterns?: string[];
  }
): boolean {
  try {
    const parsed = new URL(targetUrl);

    // Même domaine / origine requis par défaut
    const sameOriginRequired = options?.sameOrigin !== false;
    if (sameOriginRequired) {
      if (parsed.protocol === 'file:') {
        try {
          const startParsed = new URL(startOrigin);
          const startPath = startParsed.pathname;
          const startDir = startPath.substring(0, startPath.lastIndexOf('/'));
          if (!parsed.pathname.startsWith(startDir)) {
            return false;
          }
        } catch {
          // Si startOrigin n'est pas une URL valide
        }
      } else if (parsed.origin !== startOrigin) {
        return false;
      }
    }

    // Exclusion des extensions de fichiers binaires, images, médias, etc.
    const pathnameLower = parsed.pathname.toLowerCase();
    for (const ext of IGNORED_EXTENSIONS) {
      if (pathnameLower.endsWith(ext)) {
        return false;
      }
    }

    // Filtres d'exclusion optionnels
    if (options?.disallowedPatterns) {
      for (const pattern of options.disallowedPatterns) {
        if (new RegExp(pattern, 'i').test(targetUrl)) {
          return false;
        }
      }
    }

    // Filtres d'inclusion optionnels
    if (options?.allowedPatterns && options.allowedPatterns.length > 0) {
      const isAllowed = options.allowedPatterns.some((pattern) => new RegExp(pattern, 'i').test(targetUrl));
      if (!isAllowed) {
        return false;
      }
    }

    return true;
  } catch {
    return false;
  }
}

/**
 * Extrait les cibles d'URL potentielles depuis les attributs d'un élément (bouton, lien, div cliquable)
 */
export function extractUrlsFromAttributes(attrs: Record<string, string | null | undefined>): string[] {
  const found: string[] = [];
  const targetKeys = [
    'href',
    'data-href',
    'data-url',
    'data-to',
    'data-target',
    'data-path',
    'data-link',
    'data-route',
    'data-navigate',
    'routerlink',
    'ng-reflect-router-link',
    'formaction'
  ];

  for (const key of targetKeys) {
    const val = attrs[key];
    if (val && typeof val === 'string') {
      const trimmed = val.trim();
      if (
        trimmed &&
        !trimmed.startsWith('#') &&
        !trimmed.startsWith('javascript:') &&
        !trimmed.startsWith('mailto:') &&
        !trimmed.startsWith('tel:')
      ) {
        found.push(trimmed);
      }
    }
  }

  const onclick = attrs['onclick'];
  if (onclick && typeof onclick === 'string') {
    const regexes = [
      /(?:window\.)?location(?:\.href)?\s*=\s*['"`]([^'"`]+)['"`]/gi,
      /(?:window\.)?location\.(?:assign|replace)\(\s*['"`]([^'"`]+)['"`]/gi,
      /window\.open\(\s*['"`]([^'"`]+)['"`]/gi,
      /(?:router\.push|navigate)\(\s*['"`]([^'"`]+)['"`]/gi,
      /history\.(?:pushState|replaceState)\([^,]+,[^,]+,\s*['"`]([^'"`]+)['"`]/gi
    ];

    for (const re of regexes) {
      let match: RegExpExecArray | null;
      while ((match = re.exec(onclick)) !== null) {
        if (match[1]) {
          const raw = match[1].trim();
          if (raw && !raw.startsWith('#') && !raw.startsWith('javascript:')) {
            found.push(raw);
          }
        }
      }
    }
  }

  return found;
}

/**
 * Extrait tous les liens et cibles interactives valides et éligibles depuis le DOM d'une page
 * (balises <a>, mais aussi boutons avec data-href, onclick, routerLink, etc.)
 */
export async function extractLinksFromPage(
  page: Page,
  currentUrl: string,
  startOrigin: string,
  options?: {
    sameOrigin?: boolean;
    allowedPatterns?: string[];
    disallowedPatterns?: string[];
  }
): Promise<string[]> {
  try {
    const rawTargets = await page.evaluate(() => {
      const results: string[] = [];
      const attrNames = [
        'href',
        'data-href',
        'data-url',
        'data-to',
        'data-target',
        'data-path',
        'data-link',
        'data-route',
        'data-navigate',
        'routerlink',
        'ng-reflect-router-link',
        'formaction'
      ];

      // 1. Tous les liens <a[href]>
      const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'));
      for (const a of anchors) {
        const href = a.getAttribute('href');
        if (href) results.push(href);
      }

      // 2. Boutons et éléments interactifs avec attributs de routage/navigation
      const interactiveSelector =
        'button, [role="button"], [role="link"], [data-href], [data-url], [data-to], [data-path], [data-link], [routerlink], [onclick]';
      const elements = Array.from(document.querySelectorAll<HTMLElement>(interactiveSelector));

      const onclickRegexes = [
        /(?:window\.)?location(?:\.href)?\s*=\s*['"`]([^'"`]+)['"`]/gi,
        /(?:window\.)?location\.(?:assign|replace)\(\s*['"`]([^'"`]+)['"`]/gi,
        /window\.open\(\s*['"`]([^'"`]+)['"`]/gi,
        /(?:router\.push|navigate)\(\s*['"`]([^'"`]+)['"`]/gi,
        /history\.(?:pushState|replaceState)\([^,]+,[^,]+,\s*['"`]([^'"`]+)['"`]/gi
      ];

      for (const el of elements) {
        for (const attr of attrNames) {
          const val = el.getAttribute(attr);
          if (val) results.push(val);
        }

        const onclick = el.getAttribute('onclick');
        if (onclick) {
          for (const re of onclickRegexes) {
            re.lastIndex = 0;
            let match: RegExpExecArray | null;
            while ((match = re.exec(onclick)) !== null) {
              if (match[1]) results.push(match[1]);
            }
          }
        }
      }

      return results;
    });

    const discoveredUrls = new Set<string>();

    for (const raw of rawTargets) {
      const trimmed = raw.trim();
      if (
        !trimmed ||
        trimmed.startsWith('#') ||
        trimmed.startsWith('javascript:') ||
        trimmed.startsWith('mailto:') ||
        trimmed.startsWith('tel:')
      ) {
        continue;
      }
      const normalized = normalizeUrl(trimmed, currentUrl);
      if (normalized && isValidCrawlTarget(normalized, startOrigin, options)) {
        discoveredUrls.add(normalized);
      }
    }

    return Array.from(discoveredUrls);
  } catch (err) {
    return [];
  }
}
