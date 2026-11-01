import manifestText from '../../../public/pwa/manifest.webmanifest?raw';

let lastName: string | undefined;
let manifestUrl: string | undefined;

/** Project sealed host metadata onto browser chrome, never into HTML. */
export function applyDeploymentTitle(name: string): void {
  const title = name || 'CallYourCode';
  document.title = title;
  document.querySelector('meta[name="apple-mobile-web-app-title"]')?.setAttribute('content', title);
  document.querySelector('meta[name="application-name"]')?.setAttribute('content', title);
  if (lastName === title) return;
  lastName = title;
  const link = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
  if (!link) return;
  // Blob manifests need absolute resource URLs and a stable install identity.
  const manifest = JSON.parse(manifestText);
  manifest.name = title;
  manifest.short_name = title;
  manifest.id = new URL('/', location.href).href;
  manifest.start_url = new URL(manifest.start_url, location.href).href;
  manifest.scope = new URL(manifest.scope, location.href).href;
  for (const icon of manifest.icons) icon.src = new URL(icon.src, location.href).href;
  const previous = manifestUrl;
  manifestUrl = URL.createObjectURL(
    new Blob([JSON.stringify(manifest)], {type: 'application/manifest+json'})
  );
  link.href = manifestUrl;
  if (previous) URL.revokeObjectURL(previous);
}
