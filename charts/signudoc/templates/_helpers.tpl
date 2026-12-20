{{- define "signudoc.fullname" -}}
{{- $name := .Release.Name -}}
{{- /* CronJob names may be at most 52 characters, including the -retention suffix. */ -}}
{{- if or (gt (len $name) 42) (not (regexMatch "^[a-z][a-z0-9-]*$" $name)) -}}
  {{- $dnsLabel := regexReplaceAll "[^a-z0-9-]+" $name "-" -}}
  {{- if regexMatch "^[0-9]" $dnsLabel -}}
    {{- $dnsLabel = printf "signudoc-%s" $dnsLabel -}}
  {{- end -}}
  {{- printf "%s-%s" ($dnsLabel | trunc 34 | trimSuffix "-") ($name | sha256sum | trunc 7) -}}
{{- else -}}
  {{- $name -}}
{{- end -}}
{{- end -}}

{{- define "signudoc.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name | quote }}
{{- end -}}

{{- define "signudoc.imageRepository" -}}
{{- required "image.repository is not set: set it to the repository you pushed the app image to, see \"Build the images\" in docs/kubernetes.md" .Values.image.repository -}}
{{- end -}}

{{- /* A tag of digits only, such as a short commit hash, is a float64 in a values file. */ -}}
{{- define "signudoc.imageTag" -}}
{{- include "signudoc.envValue" (default .Chart.AppVersion .Values.image.tag) -}}
{{- end -}}

{{- define "signudoc.migrationImage" -}}
{{- $tag := include "signudoc.envValue" .Values.migration.image.tag -}}
{{- printf "%s:%s" (default (include "signudoc.imageRepository" .) .Values.migration.image.repository) (default (printf "%s-migrate" (include "signudoc.imageTag" .)) $tag) -}}
{{- end -}}

{{- /* Node selection for the migration Job and the CronJobs. Affinity is not shared:
it spreads the app replicas. */ -}}
{{- define "signudoc.jobScheduling" -}}
{{- with .Values.nodeSelector }}
nodeSelector:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.tolerations }}
tolerations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end -}}

{{- define "signudoc.strategy" -}}
{{- default (ternary "Recreate" "RollingUpdate" (eq .Values.storage.driver "local")) .Values.strategy -}}
{{- end -}}

{{- define "signudoc.podSecurityContext" -}}
runAsNonRoot: true
runAsUser: 1000
runAsGroup: 1000
fsGroup: 1000
seccompProfile:
  type: RuntimeDefault
{{- end -}}

{{- define "signudoc.containerSecurityContext" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop: [ALL]
{{- end -}}

{{- define "signudoc.secretEnvNames" -}}
{{- list "DATABASE_URL" "BETTER_AUTH_SECRET" "CRON_SECRET" "SETUP_TOKEN" | toJson -}}
{{- end -}}

{{- /* Variables the chart sets itself, with the value to use instead (or empty). */ -}}
{{- define "signudoc.managedEnv" -}}
{{- dict
  "APP_URL" "appUrl"
  "NODE_ENV" ""
  "PORT" ""
  "HOSTNAME" ""
  "STRICT_SECRETS" ""
  "STORAGE_LOCAL_DIR" ""
  "STORAGE_DRIVER" "storage.driver"
  "AZURE_STORAGE_ACCOUNT_URL" "storage.azure.accountUrl"
  "AZURE_STORAGE_CONTAINER" "storage.azure.container"
  "CLIENT_IP_HEADER" "clientIpHeader"
  "TRUSTED_PROXIES" "trustedProxies"
  | toJson -}}
{{- end -}}

{{- /* Env entries for chart secret variables that extraEnv does not replace.
Call with (list $root (list "NAME" ...)). */ -}}
{{- define "signudoc.secretEnv" -}}
{{- $root := index . 0 -}}
{{- $replaced := list -}}
{{- range $root.Values.extraEnv -}}
  {{- $replaced = append $replaced .name -}}
{{- end -}}
{{- range $name := index . 1 -}}
  {{- if not (has $name $replaced) }}
- name: {{ $name }}
  valueFrom:
    secretKeyRef:
      name: {{ required "existingSecret is required" $root.Values.existingSecret | quote }}
      key: {{ $name }}
  {{- end -}}
{{- end -}}
{{- end -}}

{{- /* The direct database URL that db/migrate.mjs prefers, read from the Secret when
present. Not added when extraEnv sets DATABASE_URL, because the Secret's value
would then point the migration at another database than the app. */ -}}
{{- define "signudoc.migrationUnpooledEnv" -}}
{{- $replaced := list -}}
{{- range .Values.extraEnv -}}
  {{- $replaced = append $replaced .name -}}
{{- end -}}
{{- if not (or (has "DATABASE_URL" $replaced) (has "DATABASE_URL_UNPOOLED" $replaced)) }}
- name: DATABASE_URL_UNPOOLED
  valueFrom:
    secretKeyRef:
      name: {{ required "existingSecret is required" .Values.existingSecret | quote }}
      key: DATABASE_URL_UNPOOLED
      optional: true
{{- end -}}
{{- end -}}

{{- /* Inline env entries for config, except names that extraEnv replaces. */ -}}
{{- define "signudoc.configEnv" -}}
{{- $replaced := list -}}
{{- range .Values.extraEnv -}}
  {{- $replaced = append $replaced .name -}}
{{- end -}}
{{- range $name, $value := .Values.config -}}
  {{- if not (or (has $name $replaced) (kindIs "invalid" $value)) }}
- name: {{ $name }}
  value: {{ include "signudoc.envValue" $value | quote }}
  {{- end -}}
{{- end -}}
{{- end -}}

{{- /* Whole numbers from a values file are float64 and would print as 1.048576e+07. */ -}}
{{- define "signudoc.envValue" -}}
{{- if and (kindIs "float64" .) (eq . (floor .)) -}}
  {{- printf "%.0f" . -}}
{{- else -}}
  {{- toString . -}}
{{- end -}}
{{- end -}}

{{- define "signudoc.clientIpHeader" -}}
{{- .Values.clientIpHeader | default "" | toString | trim | lower -}}
{{- end -}}

{{- define "signudoc.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
  {{- default (include "signudoc.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
  {{- .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "signudoc.validateStorage" -}}
{{- if not (has .Values.storage.driver (list "local" "blob" "azure")) -}}
  {{- fail "storage.driver must be local, blob, or azure" -}}
{{- end -}}
{{- $strategy := include "signudoc.strategy" . -}}
{{- if not (has $strategy (list "Recreate" "RollingUpdate")) -}}
  {{- fail "strategy must be Recreate or RollingUpdate" -}}
{{- end -}}
{{- if eq .Values.storage.driver "local" -}}
  {{- if ne (int .Values.replicaCount) 1 -}}
    {{- fail "local storage requires replicaCount=1" -}}
  {{- end -}}
  {{- if ne $strategy "Recreate" -}}
    {{- fail "local storage requires Recreate" -}}
  {{- end -}}
  {{- if .Values.autoscaling.enabled -}}
    {{- fail "local storage cannot use autoscaling" -}}
  {{- end -}}
{{- else if .Values.storage.existingClaim -}}
  {{- fail "storage.existingClaim requires local storage" -}}
{{- end -}}
{{- if and (eq .Values.storage.driver "azure") (not .Values.storage.azure.accountUrl) -}}
  {{- fail "storage.azure.accountUrl is required with storage.driver=azure" -}}
{{- end -}}
{{- if and .Values.cron.backup.enabled (ne .Values.storage.driver "blob") -}}
  {{- fail "backup requires blob storage" -}}
{{- end -}}
{{- end -}}

{{- define "signudoc.validateAddress" -}}
{{- if not (include "signudoc.clientIpHeader" .) -}}
  {{- fail "clientIpHeader is required: set it to the header your ingress writes the visitor's address to, such as x-real-ip or x-forwarded-for (see docs/self-hosting.md)" -}}
{{- end -}}
{{- if and .Values.trustedProxies (ne (include "signudoc.clientIpHeader" .) "x-forwarded-for") -}}
  {{- fail "trustedProxies requires clientIpHeader=x-forwarded-for" -}}
{{- end -}}
{{- if not (regexMatch "^(https://[^/]|http://(localhost|127\\.0\\.0\\.1)(:[0-9]+)?(/.*)?$)" (required "appUrl is required" .Values.appUrl)) -}}
  {{- fail "appUrl must use https (http is allowed only for localhost and 127.0.0.1)" -}}
{{- end -}}
{{- end -}}

{{- define "signudoc.validateEnv" -}}
{{- $managed := include "signudoc.managedEnv" . | fromJson -}}
{{- $secrets := include "signudoc.secretEnvNames" . | fromJsonArray -}}
{{- $hints := deepCopy $managed -}}
{{- /* Read by the migration Job from the Secret when present. */ -}}
{{- $_ := set $hints "DATABASE_URL_UNPOOLED" "existingSecret or extraEnv with a secretKeyRef. The URL holds a password, which does not belong in a ConfigMap" -}}
{{- range $secrets -}}
  {{- $_ := set $hints . "existingSecret (or extraEnv with a secretKeyRef)" -}}
{{- end -}}
{{- range $name, $_ := .Values.config -}}
  {{- if hasKey $hints $name -}}
    {{- $use := get $hints $name -}}
    {{- if $use -}}
      {{- fail (printf "config.%s is managed by the chart. Use %s." $name $use) -}}
    {{- end -}}
    {{- fail (printf "config.%s is set by the chart and cannot be changed." $name) -}}
  {{- end -}}
{{- end -}}
{{- range .Values.extraEnv -}}
  {{- if hasKey $managed .name -}}
    {{- fail (printf "%s is managed by the chart and cannot be set via extraEnv" .name) -}}
  {{- end -}}
{{- end -}}
{{- range $label, $_ := .Values.podLabels -}}
  {{- if has $label (list "app.kubernetes.io/name" "app.kubernetes.io/instance") -}}
    {{- fail (printf "podLabels must not set %s: it is a selector label" $label) -}}
  {{- end -}}
{{- end -}}
{{- end -}}

{{- define "signudoc.validate" -}}
{{- include "signudoc.validateStorage" . -}}
{{- include "signudoc.validateAddress" . -}}
{{- include "signudoc.validateEnv" . -}}
{{- $_ := include "signudoc.imageRepository" . -}}
{{- if not (has .Values.migration.mode (list "helm" "argocd" "disabled")) -}}
  {{- fail "migration.mode must be helm, argocd, or disabled" -}}
{{- end -}}
{{- if and (ne .Values.migration.mode "disabled") (contains "@" (include "signudoc.imageTag" .)) (not .Values.migration.image.tag) -}}
  {{- fail "image.tag is pinned by digest, so the migration image cannot be derived from it: set migration.image.tag, for example 0.9.9-migrate@sha256:<digest>" -}}
{{- end -}}
{{- end -}}
