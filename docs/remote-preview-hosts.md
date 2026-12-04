# Remote preview domains

Each device or account keeps its existing FRP proxy at `<slug>-preview.<domain>`. With target-specific domains enabled, browsers open port previews at addresses like `alice-preview-p5173.mm.seekmeans.cn`. File previews use `alice-preview-f<folder-id>.mm.seekmeans.cn`, with the same domain for files served from the same preview root. The URL path selects the HTML or Markdown file.

The HTTPS ingress routes these aliases to the existing FRP proxy and forwards the original public hostname. MirrorMixCloud binds the preview ticket and its host-only cookie to that hostname. The account's access rules still decide which files and ports it can preview.

## Configure the HTTPS ingress

Ensure wildcard DNS and TLS cover the existing tunnel domain, such as `*.mm.seekmeans.cn`. An alias adds no DNS level. Reserve names matching `<slug>-preview-p<port>` and `<slug>-preview-f<12 hex digits>` from account registration, and check for existing accounts that use those names before deploying the rule.

Add these maps in Nginx's `http` context. Replace the domain in both maps if necessary.

```nginx
map $host $mm_frp_host {
    default $host;
    "~^(?<mm_preview_proxy>[a-z0-9-]+-preview)-(?:p[0-9]{1,5}|f[0-9a-f]{12})\.mm\.seekmeans\.cn$" $mm_preview_proxy.mm.seekmeans.cn;
}

map $host $mm_preview_public_host {
    default "";
    "~^[a-z0-9-]+-preview-(?:p[0-9]{1,5}|f[0-9a-f]{12})\.mm\.seekmeans\.cn$" $host;
}
```

In the location that already proxies the wildcard domain to frps, set these headers. Keep the existing upstream and WebSocket upgrade settings. Set the preview header from the map on every request so it replaces any value supplied by the browser.

```nginx
proxy_set_header Host $mm_frp_host;
proxy_set_header X-MirrorMix-Preview-Host $mm_preview_public_host;
proxy_set_header X-Forwarded-Proto $scheme;
```

Run `nginx -t` and reload Nginx. FRP continues to register only the existing application and preview proxy names.

## Enable MirrorMixCloud

Set `remote.previewTargetHosts` to `true` in `mirrormix.config.json` (or the file selected by `MIRRORMIX_CONFIG`) and restart MirrorMixCloud. It is off by default so a server without the ingress maps keeps serving its existing preview address. Use account slugs of at most 41 characters to fit both port and file aliases within the DNS label limit.

Open two running service ports and an HTML or Markdown file from a remote browser. Reload each tab after opening the others. Each should still show its own target. For a development server with hot reload, make a small edit and check that updates reach that preview.
