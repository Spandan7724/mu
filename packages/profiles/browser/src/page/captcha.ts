// Frames a CAPTCHA provider serves itself. Judged by address, never by title: a page can call
// its own frame anything, but it can't serve one from these hosts. What is pressed inside
// answers the check and sends nothing of the user's.
const HOSTS =
  /^(www\.)?recaptcha\.net$|^(new)?assets\.hcaptcha\.com$|^challenges\.cloudflare\.com$|\.(arkoselabs|funcaptcha)\.com$/;

export function captchaFrame(address: string | undefined): boolean {
  if (!address || !URL.canParse(address)) return false;
  const { protocol, hostname, pathname } = new URL(address);
  if (protocol !== "https:") return false;
  return (
    HOSTS.test(hostname) || (hostname === "www.google.com" && pathname.startsWith("/recaptcha/"))
  );
}
