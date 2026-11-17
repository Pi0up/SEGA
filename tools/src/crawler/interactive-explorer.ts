import { Page } from 'playwright';
import { normalizeUrl, isValidCrawlTarget } from './link-extractor';

export interface InteractiveExploreOptions {
  maxInteractions?: number;
  clickTimeoutMs?: number;
  sameOrigin?: boolean;
  allowedPatterns?: string[];
  disallowedPatterns?: string[];
}

export interface ScrollOptions {
  maxSteps?: number;
  stepDelayMs?: number;
  distance?: number;
}

const DESTRUCTIVE_KEYWORDS = [
  'supprimer',
  'delete',
  'effacer',
  'destroy',
  'remove',
  'annuler',
  'cancel',
  'reset',
  'reinitialiser',
  'déconnexion',
  'deconnexion',
  'logout',
  'signout',
  'sign out',
  'payer',
  'pay',
  'checkout',
  'commander',
  'acheter',
  'buy',
  'panier'
];

/**
 * Fait défiler progressivement la page pour déclencher le lazy-loading,
 * les observateurs d'intersection (IntersectionObserver) et le scroll infini.
 */
export async function scrollPageForLazyContent(
  page: Page,
  options?: ScrollOptions
): Promise<void> {
  const maxSteps = options?.maxSteps ?? 4;
  const stepDelayMs = options?.stepDelayMs ?? 80;
  const distance = options?.distance ?? 800;

  try {
    await page.evaluate(
      async ({ steps, delay, dist }) => {
        let prevY = -1;
        for (let i = 0; i < steps; i++) {
          const currentY = window.scrollY;
          window.scrollBy({ top: dist, behavior: 'instant' });
          await new Promise((r) => setTimeout(r, delay));
          // Arrêt anticipé si le bas du document est atteint
          if (window.scrollY === currentY && window.scrollY > 0 && currentY === prevY) {
            break;
          }
          prevY = currentY;
        }
        // Attente de stabilisation brève des rendus asynchrones
        await new Promise((r) => setTimeout(r, 100));
        // Retour en haut de page pour garder la navigation principale accessible
        window.scrollTo({ top: 0, behavior: 'instant' });
        await new Promise((r) => setTimeout(r, 50));
      },
      { steps: maxSteps, delay: stepDelayMs, dist: distance }
    );
  } catch (err) {
    // Échec de défilement non bloquant
  }
}

/**
 * Explore dynamiquement les éléments interactifs (boutons, accordéons, menus déroulants, onglets)
 * pour découvrir de nouvelles pages et routes SPA.
 */
export async function interactAndDiscoverUrls(
  page: Page,
  currentUrl: string,
  startOrigin: string,
  options?: InteractiveExploreOptions
): Promise<string[]> {
  const maxInteractions = Math.max(1, options?.maxInteractions ?? 10);
  const clickTimeoutMs = Math.max(500, options?.clickTimeoutMs ?? 1200);
  const discoveredUrls = new Set<string>();

  const registerTarget = (raw: string | null | undefined) => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (
      !trimmed ||
      trimmed.startsWith('#') ||
      trimmed.startsWith('javascript:') ||
      trimmed.startsWith('mailto:') ||
      trimmed.startsWith('tel:')
    ) {
      return;
    }
    const normalized = normalizeUrl(trimmed, currentUrl);
    if (normalized && isValidCrawlTarget(normalized, startOrigin, options)) {
      discoveredUrls.add(normalized);
    }
  };

  // Intercepteur pour fermer automatiquement les boîtes de dialogue (alert, confirm, prompt)
  const dialogDismissHandler = (dialog: any) => {
    dialog.dismiss().catch(() => {});
  };
  page.on('dialog', dialogDismissHandler);

  try {
    // 1. Injection d'un espion sur l'API History pour intercepter les navigations SPA (pushState / replaceState)
    await page.evaluate(() => {
      const w = window as any;
      if (!w.__sega_discovered_routes) {
        w.__sega_discovered_routes = [];
        const originalPush = history.pushState;
        history.pushState = function (...args) {
          if (args[2]) w.__sega_discovered_routes.push(String(args[2]));
          return originalPush.apply(this, args);
        };
        const originalReplace = history.replaceState;
        history.replaceState = function (...args) {
          if (args[2]) w.__sega_discovered_routes.push(String(args[2]));
          return originalReplace.apply(this, args);
        };
      }
    });

    // 2. Découverte des cibles interactives prioritaires
    // A) Boutons de divulgation / accordéons / menus fermés
    // B) Boutons de navigation et onglets non destructifs
    const candidateSelectors = await page.evaluate((destructiveKeywords) => {
      const candidates: Array<{ selector: string; type: 'disclosure' | 'action'; text: string }> = [];

      // 1. Éléments de divulgation (menus, accordéons, dropdowns)
      const disclosureElements = document.querySelectorAll<HTMLElement>(
        'button[aria-expanded="false"], [role="button"][aria-expanded="false"], details:not([open]) > summary, [role="combobox"][aria-expanded="false"], .menu-toggle, .navbar-toggler, button[aria-label*="menu" i]'
      );

      disclosureElements.forEach((el, idx) => {
        if (candidates.length >= 20) return;
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          const testId = `sega-disclosure-${idx}`;
          el.setAttribute('data-sega-interact', testId);
          candidates.push({
            selector: `[data-sega-interact="${testId}"]`,
            type: 'disclosure',
            text: (el.textContent || el.getAttribute('aria-label') || '').trim()
          });
        }
      });

      // 2. Onglets inactifs
      const inactiveTabs = document.querySelectorAll<HTMLElement>('[role="tab"]:not([aria-selected="true"])');
      inactiveTabs.forEach((tab, idx) => {
        if (candidates.length >= 25) return;
        const rect = tab.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          const testId = `sega-tab-${idx}`;
          tab.setAttribute('data-sega-interact', testId);
          candidates.push({
            selector: `[data-sega-interact="${testId}"]`,
            type: 'disclosure',
            text: (tab.textContent || tab.getAttribute('aria-label') || '').trim()
          });
        }
      });

      // 3. Boutons et actions navigables
      const buttons = document.querySelectorAll<HTMLElement>('button:not([disabled]), [role="button"]:not([disabled])');
      buttons.forEach((btn, idx) => {
        if (candidates.length >= 30) return;
        if (btn.getAttribute('data-sega-interact')) return;

        const text = (btn.textContent || btn.getAttribute('aria-label') || btn.getAttribute('title') || '').toLowerCase();
        // Éviter les actions destructives
        const isDestructive = destructiveKeywords.some((kw: string) => text.includes(kw));
        if (isDestructive) return;

        // Éviter la soumission de formulaires contenant des champs de saisie
        const parentForm = btn.closest('form');
        if (parentForm && (btn.getAttribute('type') === 'submit' || !btn.getAttribute('type'))) {
          if (parentForm.querySelector('input:not([type="hidden"]), textarea, select')) {
            return;
          }
        }

        const rect = btn.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          const testId = `sega-action-${idx}`;
          btn.setAttribute('data-sega-interact', testId);
          candidates.push({
            selector: `[data-sega-interact="${testId}"]`,
            type: 'action',
            text
          });
        }
      });

      return candidates;
    }, DESTRUCTIVE_KEYWORDS);

    let interactionCount = 0;

    for (const candidate of candidateSelectors) {
      if (interactionCount >= maxInteractions) {
        break;
      }

      try {
        const locator = page.locator(candidate.selector).first();
        const isVisible = await locator.isVisible().catch(() => false);
        if (!isVisible) continue;

        const urlBefore = page.url();

        // Clic avec délai d'attente court pour ne jamais bloquer
        await locator.click({ timeout: clickTimeoutMs }).catch(() => {});
        interactionCount++;

        await page.waitForTimeout(80);

        // A) Vérifier si l'URL de la page a changé suite au clic
        const urlAfter = page.url();
        if (urlAfter && urlAfter !== urlBefore) {
          registerTarget(urlAfter);
          // Naviguer en arrière pour rétablir la page d'origine
          await page.goto(currentUrl, { waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => {});
          await page.waitForTimeout(80);
          continue;
        }

        // B) Vérifier les routes capturées par l'espion SPA History
        const capturedRoutes = await page
          .evaluate(() => {
            const w = window as any;
            const routes: string[] = w.__sega_discovered_routes ? [...w.__sega_discovered_routes] : [];
            w.__sega_discovered_routes = [];
            return routes;
          })
          .catch(() => []);

        for (const route of capturedRoutes) {
          registerTarget(route);
        }

        // C) Vérifier si le clic a révélé de nouveaux liens <a> ou éléments avec data-href
        const newlyRevealedUrls = await page
          .evaluate(() => {
            const targets: string[] = [];
            const links = Array.from(document.querySelectorAll<HTMLElement>('a[href], [data-href], [data-url], [data-to]'));
            for (const el of links) {
              const href = el.getAttribute('href') || el.getAttribute('data-href') || el.getAttribute('data-url') || el.getAttribute('data-to');
              if (href) targets.push(href);
            }
            return targets;
          })
          .catch(() => []);

        for (const target of newlyRevealedUrls) {
          registerTarget(target);
        }
      } catch (clickErr) {
        // Erreur de clic ignorée pour assurer la résilience
      }
    }

    // Récupérer une dernière fois les routes SPA restantes
    const remainingRoutes = await page
      .evaluate(() => {
        const w = window as any;
        return w.__sega_discovered_routes ? [...w.__sega_discovered_routes] : [];
      })
      .catch(() => []);

    for (const route of remainingRoutes) {
      registerTarget(route);
    }
  } finally {
    page.off('dialog', dialogDismissHandler);
  }

  return Array.from(discoveredUrls);
}
