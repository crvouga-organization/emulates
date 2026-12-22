import type { MockCreateOptions, MockSurface } from "@crvouga/emulates-service"
import type { createRuntime as createAcm } from "@crvouga/emulates-service-acm"
import type { createRuntime as createAha } from "@crvouga/emulates-service-aha"
import type { createRuntime as createAirtable } from "@crvouga/emulates-service-airtable"
import type { createRuntime as createAnthropic } from "@crvouga/emulates-service-anthropic"
import type { createRuntime as createApigateway } from "@crvouga/emulates-service-apigateway"
import type { createRuntime as createAppStoreConnect } from "@crvouga/emulates-service-app-store-connect"
import type { createRuntime as createApple } from "@crvouga/emulates-service-apple"
import type { createRuntime as createAws } from "@crvouga/emulates-service-aws"
import type { createRuntime as createAwsIot } from "@crvouga/emulates-service-aws-iot"
import type { createRuntime as createAwsSecrets } from "@crvouga/emulates-service-aws-secrets"
import type { createRuntime as createAwsSpeech } from "@crvouga/emulates-service-aws-speech"
import type { createRuntime as createBedrock } from "@crvouga/emulates-service-bedrock"
import type { createRuntime as createBrevo } from "@crvouga/emulates-service-brevo"
import type { createRuntime as createCaretalk } from "@crvouga/emulates-service-caretalk"
import type { createRuntime as createCheckr } from "@crvouga/emulates-service-checkr"
import type { createRuntime as createClerk } from "@crvouga/emulates-service-clerk"
import type { createRuntime as createCloudcontrol } from "@crvouga/emulates-service-cloudcontrol"
import type { createRuntime as createCloudformation } from "@crvouga/emulates-service-cloudformation"
import type { createRuntime as createCloudwatch } from "@crvouga/emulates-service-cloudwatch"
import type { createRuntime as createCloudwatchLogs } from "@crvouga/emulates-service-cloudwatch-logs"
import type { createRuntime as createCognito } from "@crvouga/emulates-service-cognito"
import type { createRuntime as createConfig } from "@crvouga/emulates-service-config"
import type { createRuntime as createCustomerio } from "@crvouga/emulates-service-customerio"
import type { createRuntime as createDaily } from "@crvouga/emulates-service-daily"
import type { createRuntime as createDocker } from "@crvouga/emulates-service-docker"
import type { createRuntime as createDynamodb } from "@crvouga/emulates-service-dynamodb"
import type { createRuntime as createDynamodbStreams } from "@crvouga/emulates-service-dynamodb-streams"
import type { createRuntime as createEasypost } from "@crvouga/emulates-service-easypost"
import type { createRuntime as createEc2 } from "@crvouga/emulates-service-ec2"
import type { createRuntime as createECS } from "@crvouga/emulates-service-ecs"
import type { createRuntime as createEdamam } from "@crvouga/emulates-service-edamam"
import type { createRuntime as createElasticsearch } from "@crvouga/emulates-service-elasticsearch"
import type { createRuntime as createElevenlabs } from "@crvouga/emulates-service-elevenlabs"
import type { createRuntime as createEmbeds } from "@crvouga/emulates-service-embeds"
import type { createRuntime as createEmqx } from "@crvouga/emulates-service-emqx"
import type { createRuntime as createEventBridge } from "@crvouga/emulates-service-eventbridge"
import type { createRuntime as createExpoPush } from "@crvouga/emulates-service-expo-push"
import type { createRuntime as createFal } from "@crvouga/emulates-service-fal"
import type { createRuntime as createFcm } from "@crvouga/emulates-service-fcm"
import type { createRuntime as createFirehose } from "@crvouga/emulates-service-firehose"
import type { createRuntime as createFirstpromoter } from "@crvouga/emulates-service-firstpromoter"
import type { createRuntime as createFitbit } from "@crvouga/emulates-service-fitbit"
import type { createRuntime as createFlex } from "@crvouga/emulates-service-flex"
import type { createRuntime as createFormbricks } from "@crvouga/emulates-service-formbricks"
import type { createRuntime as createFullscript } from "@crvouga/emulates-service-fullscript"
import type { createRuntime as createGarminHealth } from "@crvouga/emulates-service-garmin-health"
import type { createRuntime as createGenebygene } from "@crvouga/emulates-service-genebygene"
import type { createRuntime as createGithub } from "@crvouga/emulates-service-github"
import type { createRuntime as createGoogle } from "@crvouga/emulates-service-google"
import type { createRuntime as createGoogleAds } from "@crvouga/emulates-service-google-ads"
import type { createRuntime as createGoogleAnalytics } from "@crvouga/emulates-service-google-analytics"
import type { createRuntime as createGoogleCalendar } from "@crvouga/emulates-service-google-calendar"
import type { createRuntime as createGoogleFonts } from "@crvouga/emulates-service-google-fonts"
import type { createRuntime as createGoogleMaps } from "@crvouga/emulates-service-google-maps"
import type { createRuntime as createGoogleTagManager } from "@crvouga/emulates-service-google-tag-manager"
import type { createRuntime as createHealthie } from "@crvouga/emulates-service-healthie"
import type { createRuntime as createHermes } from "@crvouga/emulates-service-hermes"
import type { createRuntime as createHiggsfield } from "@crvouga/emulates-service-higgsfield"
import type { createRuntime as createHuggingFace } from "@crvouga/emulates-service-hugging-face"
import type { createRuntime as createIam } from "@crvouga/emulates-service-iam"
import type { createRuntime as createInfisical } from "@crvouga/emulates-service-infisical"
import type { createRuntime as createIntercom } from "@crvouga/emulates-service-intercom"
import type { createRuntime as createJunction } from "@crvouga/emulates-service-junction"
import type { createRuntime as createKillBill } from "@crvouga/emulates-service-kill-bill"
import type { createRuntime as createKinesis } from "@crvouga/emulates-service-kinesis"
import type { createRuntime as createKlaviyo } from "@crvouga/emulates-service-klaviyo"
import type { createRuntime as createKms } from "@crvouga/emulates-service-kms"
import type { createRuntime as createLambda } from "@crvouga/emulates-service-lambda"
import type { createRuntime as createLangfuse } from "@crvouga/emulates-service-langfuse"
import type { createRuntime as createLifefile } from "@crvouga/emulates-service-lifefile"
import type { createRuntime as createLifefileV2 } from "@crvouga/emulates-service-lifefile-v2"
import type { createRuntime as createLinear } from "@crvouga/emulates-service-linear"
import type { createRuntime as createLivekit } from "@crvouga/emulates-service-livekit"
import type { createRuntime as createLlamacloud } from "@crvouga/emulates-service-llamacloud"
import type { createRuntime as createMailosaur } from "@crvouga/emulates-service-mailosaur"
import type { createRuntime as createMediaconvert } from "@crvouga/emulates-service-mediaconvert"
import type { createRuntime as createMedplum } from "@crvouga/emulates-service-medplum"
import type { createRuntime as createMeta } from "@crvouga/emulates-service-meta"
import type { createRuntime as createMicrosoft } from "@crvouga/emulates-service-microsoft"
import type { createRuntime as createMongoatlas } from "@crvouga/emulates-service-mongoatlas"
import type { createRuntime as createMosaic } from "@crvouga/emulates-service-mosaic"
import type { createRuntime as createNotion } from "@crvouga/emulates-service-notion"
import type { createRuntime as createOauth } from "@crvouga/emulates-service-oauth"
import type { createRuntime as createOdx } from "@crvouga/emulates-service-odx"
import type { createRuntime as createOkta } from "@crvouga/emulates-service-okta"
import type { createRuntime as createOpenWearables } from "@crvouga/emulates-service-open-wearables"
import type { createRuntime as createOpenAI } from "@crvouga/emulates-service-openai"
import type { createRuntime as createOpensearch } from "@crvouga/emulates-service-opensearch"
import type { createRuntime as createOtel } from "@crvouga/emulates-service-otel"
import type { createRuntime as createOura } from "@crvouga/emulates-service-oura"
import type { createRuntime as createPaddle } from "@crvouga/emulates-service-paddle"
import type { createRuntime as createPayloadCms } from "@crvouga/emulates-service-payload-cms"
import type { createRuntime as createPersona } from "@crvouga/emulates-service-persona"
import type { createRuntime as createPharmetika } from "@crvouga/emulates-service-pharmetika"
import type { createRuntime as createPlane } from "@crvouga/emulates-service-plane"
import type { createRuntime as createPolar } from "@crvouga/emulates-service-polar"
import type { createRuntime as createPosthog } from "@crvouga/emulates-service-posthog"
import type { createRuntime as createPrism } from "@crvouga/emulates-service-prism"
import type { createRuntime as createRecaptcha } from "@crvouga/emulates-service-recaptcha"
import type { createRuntime as createRedshift } from "@crvouga/emulates-service-redshift"
import type { createRuntime as createResend } from "@crvouga/emulates-service-resend"
import type { createRuntime as createResourceGroups } from "@crvouga/emulates-service-resource-groups"
import type { createRuntime as createResourceGroupsTaggingApi } from "@crvouga/emulates-service-resource-groups-tagging-api"
import type { createRuntime as createRoute53 } from "@crvouga/emulates-service-route53"
import type { createRuntime as createRoute53resolver } from "@crvouga/emulates-service-route53resolver"
import type { createRuntime as createRxvortex } from "@crvouga/emulates-service-rxvortex"
import type { createRuntime as createS3 } from "@crvouga/emulates-service-s3"
import type { createRuntime as createS3Control } from "@crvouga/emulates-service-s3-control"
import type { createRuntime as createScheduler } from "@crvouga/emulates-service-scheduler"
import type { createRuntime as createSentry } from "@crvouga/emulates-service-sentry"
import type { createRuntime as createSes } from "@crvouga/emulates-service-ses"
import type { createRuntime as createShopify } from "@crvouga/emulates-service-shopify"
import type { createRuntime as createSinch } from "@crvouga/emulates-service-sinch"
import type { createRuntime as createSlack } from "@crvouga/emulates-service-slack"
import type { createRuntime as createSns } from "@crvouga/emulates-service-sns"
import type { createRuntime as createSqs } from "@crvouga/emulates-service-sqs"
import type { createRuntime as createSsm } from "@crvouga/emulates-service-ssm"
import type { createRuntime as createStepFunctions } from "@crvouga/emulates-service-step-functions"
import type { createRuntime as createStripe } from "@crvouga/emulates-service-stripe"
import type { createRuntime as createSts } from "@crvouga/emulates-service-sts"
import type { createRuntime as createSupport } from "@crvouga/emulates-service-support"
import type { createRuntime as createSuunto } from "@crvouga/emulates-service-suunto"
import type { createRuntime as createSwf } from "@crvouga/emulates-service-swf"
import type { createRuntime as createTavily } from "@crvouga/emulates-service-tavily"
import type { createRuntime as createTempo } from "@crvouga/emulates-service-tempo"
import type { createRuntime as createTextract } from "@crvouga/emulates-service-textract"
import type { createRuntime as createTmdb } from "@crvouga/emulates-service-tmdb"
import type { createRuntime as createTurnstile } from "@crvouga/emulates-service-turnstile"
import type { createRuntime as createTwilio } from "@crvouga/emulates-service-twilio"
import type { createRuntime as createUnsplash } from "@crvouga/emulates-service-unsplash"
import type { createRuntime as createUploadPost } from "@crvouga/emulates-service-upload-post"
import type { createRuntime as createVanta } from "@crvouga/emulates-service-vanta"
import type { createRuntime as createVercel } from "@crvouga/emulates-service-vercel"
import type { createRuntime as createVercelAiGateway } from "@crvouga/emulates-service-vercel-ai-gateway"
import type { createRuntime as createVercelBlob } from "@crvouga/emulates-service-vercel-blob"
import type { createRuntime as createVercelBotid } from "@crvouga/emulates-service-vercel-botid"
import type { createRuntime as createVibe } from "@crvouga/emulates-service-vibe"
import type { createRuntime as createVpi } from "@crvouga/emulates-service-vpi"
import type { createRuntime as createWholescripts } from "@crvouga/emulates-service-wholescripts"
import type { createRuntime as createWhoop } from "@crvouga/emulates-service-whoop"
import type { createRuntime as createWorkos } from "@crvouga/emulates-service-workos"
import type { createRuntime as createYoutube } from "@crvouga/emulates-service-youtube"

/**
 * Every HTTP mock is created the same way and returns the same surface.
 * Extra methods stay. A missing member, or a createRuntime that cannot be called
 * with `{ sqlite?, clock?, seed?, adminKey? }`, is a type error on that line.
 */
type Factory = (options?: MockCreateOptions) => MockSurface
type Assert<T extends Factory> = T

export type SurfaceProof = [
  Assert<typeof createAws>,
  Assert<typeof createVercel>,
  Assert<typeof createGoogle>,
  Assert<typeof createApple>,
  Assert<typeof createMicrosoft>,
  Assert<typeof createOkta>,
  Assert<typeof createMongoatlas>,
  Assert<typeof createClerk>,
  Assert<typeof createLinear>,
  Assert<typeof createOura>,
  Assert<typeof createAha>,
  Assert<typeof createTavily>,
  Assert<typeof createAwsIot>,
  Assert<typeof createAwsSecrets>,
  Assert<typeof createAwsSpeech>,
  Assert<typeof createBedrock>,
  Assert<typeof createBrevo>,
  Assert<typeof createCaretalk>,
  Assert<typeof createCognito>,
  Assert<typeof createCustomerio>,
  Assert<typeof createDaily>,
  Assert<typeof createDynamodb>,
  Assert<typeof createEasypost>,
  Assert<typeof createEdamam>,
  Assert<typeof createElevenlabs>,
  Assert<typeof createEmqx>,
  Assert<typeof createFcm>,
  Assert<typeof createFirstpromoter>,
  Assert<typeof createFlex>,
  Assert<typeof createFormbricks>,
  Assert<typeof createFullscript>,
  Assert<typeof createGenebygene>,
  Assert<typeof createGoogleCalendar>,
  Assert<typeof createGoogleMaps>,
  Assert<typeof createHealthie>,
  Assert<typeof createInfisical>,
  Assert<typeof createIntercom>,
  Assert<typeof createJunction>,
  Assert<typeof createKillBill>,
  Assert<typeof createKlaviyo>,
  Assert<typeof createLifefile>,
  Assert<typeof createLifefileV2>,
  Assert<typeof createLivekit>,
  Assert<typeof createLlamacloud>,
  Assert<typeof createMailosaur>,
  Assert<typeof createMediaconvert>,
  Assert<typeof createMedplum>,
  Assert<typeof createMosaic>,
  Assert<typeof createNotion>,
  Assert<typeof createOauth>,
  Assert<typeof createGoogleAds>,
  Assert<typeof createOpenAI>,
  Assert<typeof createOdx>,
  Assert<typeof createOtel>,
  Assert<typeof createPaddle>,
  Assert<typeof createPayloadCms>,
  Assert<typeof createPersona>,
  Assert<typeof createPharmetika>,
  Assert<typeof createPlane>,
  Assert<typeof createPosthog>,
  Assert<typeof createPrism>,
  Assert<typeof createRecaptcha>,
  Assert<typeof createResend>,
  Assert<typeof createRxvortex>,
  Assert<typeof createSentry>,
  Assert<typeof createS3>,
  Assert<typeof createSlack>,
  Assert<typeof createSqs>,
  Assert<typeof createStepFunctions>,
  Assert<typeof createStripe>,
  Assert<typeof createTempo>,
  Assert<typeof createTextract>,
  Assert<typeof createTwilio>,
  Assert<typeof createTurnstile>,
  Assert<typeof createVercelBlob>,
  Assert<typeof createVpi>,
  Assert<typeof createVanta>,
  Assert<typeof createWholescripts>,
  Assert<typeof createAppStoreConnect>,
  Assert<typeof createAirtable>,
  Assert<typeof createCheckr>,
  Assert<typeof createWhoop>,
  Assert<typeof createWorkos>,
  Assert<typeof createECS>,
  Assert<typeof createEventBridge>,
  Assert<typeof createVibe>,
  Assert<typeof createUnsplash>,
  Assert<typeof createUploadPost>,
  Assert<typeof createTmdb>,
  Assert<typeof createYoutube>,
  Assert<typeof createMeta>,
  Assert<typeof createShopify>,
  Assert<typeof createSinch>,
  Assert<typeof createKinesis>,
  Assert<typeof createSsm>,
  Assert<typeof createKms>,
  Assert<typeof createCloudwatch>,
  Assert<typeof createDocker>,
  Assert<typeof createS3Control>,
  Assert<typeof createCloudwatchLogs>,
  Assert<typeof createSns>,
  Assert<typeof createConfig>,
  Assert<typeof createOpensearch>,
  Assert<typeof createResourceGroupsTaggingApi>,
  Assert<typeof createScheduler>,
  Assert<typeof createRoute53resolver>,
  Assert<typeof createCloudcontrol>,
  Assert<typeof createRedshift>,
  Assert<typeof createIam>,
  Assert<typeof createGithub>,
  Assert<typeof createSupport>,
  Assert<typeof createLambda>,
  Assert<typeof createDynamodbStreams>,
  Assert<typeof createHermes>,
  Assert<typeof createFirehose>,
  Assert<typeof createSes>,
  Assert<typeof createCloudformation>,
  Assert<typeof createSwf>,
  Assert<typeof createElasticsearch>,
  Assert<typeof createApigateway>,
  Assert<typeof createSts>,
  Assert<typeof createAcm>,
  Assert<typeof createOpenWearables>,
  Assert<typeof createEc2>,
  Assert<typeof createResourceGroups>,
  Assert<typeof createRoute53>,
  Assert<typeof createFitbit>,
  Assert<typeof createGarminHealth>,
  Assert<typeof createPolar>,
  Assert<typeof createAnthropic>,
  Assert<typeof createExpoPush>,
  Assert<typeof createLangfuse>,
  Assert<typeof createHuggingFace>,
  Assert<typeof createFal>,
  Assert<typeof createHiggsfield>,
  Assert<typeof createSuunto>,
  Assert<typeof createEmbeds>,
  Assert<typeof createGoogleAnalytics>,
  Assert<typeof createGoogleFonts>,
  Assert<typeof createGoogleTagManager>,
  Assert<typeof createVercelAiGateway>,
  Assert<typeof createVercelBotid>,
]
