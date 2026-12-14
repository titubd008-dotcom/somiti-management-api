param(
  [Parameter(Mandatory=$true)][string]$ProjectId,
  [Parameter(Mandatory=$true)][string]$Region,
  [Parameter(Mandatory=$true)][string]$Service,
  [Parameter(Mandatory=$true)][string]$MongoUriSecret,
  [Parameter(Mandatory=$true)][string]$DeviceSecret,
  [Parameter(Mandatory=$true)][string]$FirebaseProjectId,
  [Parameter(Mandatory=$true)][string]$MongoDb,
  [Parameter(Mandatory=$true)][string]$CorsOrigins
)

$ErrorActionPreference = 'Stop'

gcloud config set project $ProjectId
gcloud builds submit --tag "gcr.io/$ProjectId/$Service"

gcloud run deploy $Service `
  --image "gcr.io/$ProjectId/$Service" `
  --region $Region `
  --platform managed `
  --allow-unauthenticated `
  --min-instances 1 `
  --set-env-vars "NODE_ENV=production,FIREBASE_PROJECT_ID=$FirebaseProjectId,MONGODB_DB=$MongoDb,MIN_APP_VERSION=1.0.5,API_RATE_LIMIT_PER_MINUTE=120,CORS_ORIGINS=$CorsOrigins" `
  --set-secrets "MONGODB_URI=$MongoUriSecret:latest,DEVICE_ID_HMAC_SECRET=$DeviceSecret:latest"
