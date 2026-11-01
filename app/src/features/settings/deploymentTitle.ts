/** Project sealed host metadata onto browser chrome, never into HTML. */
export function applyDeploymentTitle(name: string): void {
  const title = name || 'CallYourCode';
  document.title = title;
  document.querySelector('meta[name="apple-mobile-web-app-title"]')?.setAttribute('content', title);
  document.querySelector('meta[name="application-name"]')?.setAttribute('content', title);
}
