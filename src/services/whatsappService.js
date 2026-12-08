const { uploadToCloudinary, cleanEnvValue } = require('./cloudinaryService');
const baileysService = require('./baileysWhatsAppService');

const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5MB WhatsApp Cloud API media limit

class WhatsAppServiceError extends Error {
  constructor(message, { statusCode = 500, code = 'WHATSAPP_ERROR', details = null } = {}) {
    super(message);
    this.name = 'WhatsAppServiceError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

/**
 * Normalize a phone number into strict E.164 format (+<country><subscriber>)
 * and digit-only format required by Meta WhatsApp Cloud API.
 */
const normalizePhoneNumber = (rawPhone, defaultCountryCode = '+91') => {
  if (!rawPhone || typeof rawPhone !== 'string') {
    throw new WhatsAppServiceError('WhatsApp phone number is required.', {
      statusCode: 400,
      code: 'INVALID_PHONE_NUMBER'
    });
  }

  let cleaned = rawPhone.trim().replace(/[\s\-().]/g, '');
  if (cleaned.startsWith('00')) {
    cleaned = `+${cleaned.slice(2)}`;
  }

  const normalizedCC = String(defaultCountryCode || '+91').replace(/[^\d+]/g, '');
  const ccDigits = normalizedCC.replace(/^\+/, '') || '91';

  let digits = '';
  if (cleaned.startsWith('+')) {
    digits = cleaned.slice(1).replace(/\D/g, '');
  } else {
    const rawDigits = cleaned.replace(/\D/g, '');
    if (rawDigits.length === 10) {
      digits = `${ccDigits}${rawDigits}`;
    } else if (rawDigits.length === 11 && rawDigits.startsWith('0')) {
      digits = `${ccDigits}${rawDigits.slice(1)}`;
    } else {
      digits = rawDigits;
    }
  }

  if (!/^[1-9]\d{7,14}$/.test(digits)) {
    throw new WhatsAppServiceError(
      'Please enter a valid WhatsApp number with country code (e.g. +91 9876543210).',
      { statusCode: 400, code: 'INVALID_PHONE_NUMBER' }
    );
  }

  return {
    e164: `+${digits}`,
    digits
  };
};

/**
 * Validate base64 image payload using magic-byte inspection and WhatsApp size limits.
 */
const parseImageBase64 = (imageBase64) => {
  if (!imageBase64 || typeof imageBase64 !== 'string') {
    throw new WhatsAppServiceError('Report image payload is required.', {
      statusCode: 400,
      code: 'INVALID_IMAGE_PAYLOAD'
    });
  }

  const trimmed = imageBase64.trim();
  const base64Marker = ';base64,';
  const markerIdx = trimmed.indexOf(base64Marker);
  const rawBase64 = (markerIdx !== -1 ? trimmed.slice(markerIdx + base64Marker.length) : trimmed).replace(/\s+/g, '');

  const buffer = Buffer.from(rawBase64, 'base64');
  if (!buffer || buffer.length < 64) {
    throw new WhatsAppServiceError('Invalid or corrupted report image payload.', {
      statusCode: 400,
      code: 'INVALID_IMAGE_PAYLOAD'
    });
  }

  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new WhatsAppServiceError(
      `Report image exceeds WhatsApp's 5 MB media size limit (${(buffer.length / (1024 * 1024)).toFixed(2)} MB).`,
      { statusCode: 413, code: 'IMAGE_TOO_LARGE' }
    );
  }

  const isPng = buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isWebp =
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP';

  if (!isPng && !isJpeg && !isWebp) {
    throw new WhatsAppServiceError('Unsupported image format. Please send a PNG, JPEG, or WebP image.', {
      statusCode: 400,
      code: 'UNSUPPORTED_IMAGE_FORMAT'
    });
  }

  const mimeType = isPng ? 'image/png' : isJpeg ? 'image/jpeg' : 'image/webp';
  const extension = isPng ? 'png' : isJpeg ? 'jpg' : 'webp';
  const dataUri = `data:${mimeType};base64,${rawBase64}`;

  return { buffer, mimeType, extension, dataUri };
};

/**
 * Inspect configured WhatsApp Business gateway credentials without exposing secrets.
 */
const getWhatsAppGatewayStatus = async () => {
  const explicitProvider = cleanEnvValue(process.env.WHATSAPP_PROVIDER).toLowerCase();

  const metaToken = cleanEnvValue(process.env.WHATSAPP_ACCESS_TOKEN);
  const metaPhoneId = cleanEnvValue(process.env.WHATSAPP_PHONE_NUMBER_ID);
  const metaTemplate = cleanEnvValue(process.env.WHATSAPP_TEMPLATE_NAME);
  const metaConfigured = Boolean(metaToken && metaPhoneId);

  const twilioSid = cleanEnvValue(process.env.TWILIO_ACCOUNT_SID);
  const twilioToken = cleanEnvValue(process.env.TWILIO_AUTH_TOKEN);
  const twilioFrom = cleanEnvValue(process.env.TWILIO_WHATSAPP_FROM);
  const twilioConfigured = Boolean(twilioSid && twilioToken && twilioFrom);

  const baileysStatus = await baileysService.getBaileysStatus();
  const baileysSupported = Boolean(!baileysStatus.isServerless || baileysStatus.isRemoteBridge);

  let activeProvider = null;
  if (explicitProvider === 'baileys') {
    activeProvider = 'baileys';
  } else if (explicitProvider === 'meta' && metaConfigured) {
    activeProvider = 'meta';
  } else if (explicitProvider === 'twilio' && twilioConfigured) {
    activeProvider = 'twilio';
  } else if (!explicitProvider) {
    if (metaConfigured) activeProvider = 'meta';
    else if (twilioConfigured) activeProvider = 'twilio';
    else if (baileysSupported) activeProvider = 'baileys';
  }

  const configured =
    activeProvider === 'baileys'
      ? baileysSupported
      : Boolean(activeProvider);

  return {
    configured,
    provider: activeProvider,
    mode:
      activeProvider === 'baileys'
        ? 'linked_device_qr'
        : activeProvider === 'meta'
        ? metaTemplate
          ? 'template'
          : 'direct_image'
        : activeProvider === 'twilio'
        ? 'twilio_media'
        : null,
    templateName: activeProvider === 'meta' && metaTemplate ? metaTemplate : null,
    baileys: activeProvider === 'baileys' ? baileysStatus : null,
    providers: {
      baileys: { configured: baileysSupported, connected: baileysStatus.connected },
      meta: { configured: metaConfigured },
      twilio: { configured: twilioConfigured }
    }
  };
};

const formatMetaErrorMessage = (errorPayload) => {
  const errObj = errorPayload?.error || {};
  const code = errObj.code;
  const message = errObj.error_user_msg || errObj.message || 'Meta WhatsApp Cloud API request failed.';

  if (code === 190) {
    return 'WhatsApp Cloud API access token is invalid or expired. Please update WHATSAPP_ACCESS_TOKEN on the server.';
  }
  if (code === 131047) {
    return '24-hour customer care window has expired for this number. Configure an approved WHATSAPP_TEMPLATE_NAME with an image header to message any number anytime.';
  }
  if (code === 131030) {
    return 'Recipient number is not in your Meta test allowlist. Add the number in Meta Developer Portal or switch your app to Live mode.';
  }
  if (code === 131026) {
    return 'This phone number is not registered on WhatsApp or cannot receive messages.';
  }
  return message;
};

/**
 * Send report image directly via Meta WhatsApp Business Cloud API.
 * Uploads binary PNG directly to /{phoneNumberId}/media to avoid external URL fetch issues.
 */
const sendViaMetaCloudApi = async ({ digits, buffer, mimeType, extension, caption, reportId, groupName }) => {
  const accessToken = cleanEnvValue(process.env.WHATSAPP_ACCESS_TOKEN);
  const phoneNumberId = cleanEnvValue(process.env.WHATSAPP_PHONE_NUMBER_ID);
  const graphVersion = cleanEnvValue(process.env.WHATSAPP_GRAPH_VERSION) || 'v21.0';
  const templateName = cleanEnvValue(process.env.WHATSAPP_TEMPLATE_NAME);
  const templateLang = cleanEnvValue(process.env.WHATSAPP_TEMPLATE_LANG) || 'en';
  const includeTemplateParams = cleanEnvValue(process.env.WHATSAPP_TEMPLATE_INCLUDE_PARAMS).toLowerCase() === 'true';

  const baseUrl = `https://graph.facebook.com/${graphVersion}/${phoneNumberId}`;

  // 1. Upload PNG directly to Meta Media API
  const formData = new FormData();
  formData.append('messaging_product', 'whatsapp');
  formData.append('type', mimeType);
  formData.append(
    'file',
    new Blob([buffer], { type: mimeType }),
    `SmartSplit_Report_${reportId || 'STATEMENT'}.${extension}`
  );

  const mediaRes = await fetch(`${baseUrl}/media`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`
    },
    body: formData
  });

  const mediaJson = await mediaRes.json().catch(() => ({}));
  if (!mediaRes.ok || !mediaJson.id) {
    throw new WhatsAppServiceError(formatMetaErrorMessage(mediaJson), {
      statusCode: mediaRes.status === 401 ? 502 : 400,
      code: 'META_MEDIA_UPLOAD_FAILED',
      details: mediaJson?.error || null
    });
  }

  // 2. Dispatch message to recipient WhatsApp number
  let messageBody;
  if (templateName) {
    const components = [
      {
        type: 'header',
        parameters: [
          {
            type: 'image',
            image: { id: mediaJson.id }
          }
        ]
      }
    ];

    if (includeTemplateParams) {
      components.push({
        type: 'body',
        parameters: [
          { type: 'text', text: groupName || 'Group' },
          { type: 'text', text: reportId || 'STATEMENT' }
        ]
      });
    }

    messageBody = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: digits,
      type: 'template',
      template: {
        name: templateName,
        language: { code: templateLang },
        components
      }
    };
  } else {
    messageBody = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: digits,
      type: 'image',
      image: {
        id: mediaJson.id,
        ...(caption ? { caption: caption.slice(0, 1024) } : {})
      }
    };
  }

  const msgRes = await fetch(`${baseUrl}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(messageBody)
  });

  const msgJson = await msgRes.json().catch(() => ({}));
  if (!msgRes.ok) {
    throw new WhatsAppServiceError(formatMetaErrorMessage(msgJson), {
      statusCode: msgRes.status === 401 ? 502 : 400,
      code: 'META_MESSAGE_SEND_FAILED',
      details: msgJson?.error || null
    });
  }

  return {
    provider: 'meta',
    messageId: msgJson?.messages?.[0]?.id || null,
    mediaId: mediaJson.id
  };
};

const formatTwilioErrorMessage = (errorPayload) => {
  const code = Number(errorPayload?.code);
  const message = errorPayload?.message || 'Twilio WhatsApp API failed to send message.';

  if (code === 20003) {
    return 'Twilio authentication failed. Verify TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN on the server.';
  }
  if (code === 572002) {
    return 'Twilio Trial account restriction: Verify this recipient number under "Verified Caller IDs" in Twilio Console and activate your WhatsApp Sandbox (+1 415 523 8886), or upgrade your Twilio account.';
  }
  if (message.toLowerCase().includes('limited parameter access')) {
    return 'Twilio Trial account blocked MediaUrl (image attachment) on this account. Activate Twilio WhatsApp Sandbox / upgrade your Twilio account, or configure Meta WhatsApp Cloud API (supports free image delivery).';
  }
  if (code === 63007) {
    return 'Twilio could not find a WhatsApp channel for TWILIO_WHATSAPP_FROM. Activate WhatsApp Sandbox in Twilio Console and set TWILIO_WHATSAPP_FROM=+14155238886.';
  }
  if (code === 63015) {
    return 'Recipient has not joined your Twilio WhatsApp Sandbox yet. Ask them to send your Twilio Sandbox join code to +1 415 523 8886 on WhatsApp once.';
  }
  if (code === 63016) {
    return 'Twilio 24-hour WhatsApp session window expired for this recipient. Use an approved Twilio WhatsApp template or ask the recipient to reply to your sandbox number.';
  }
  if (code === 21211) {
    return 'Invalid recipient WhatsApp phone number format. Include country code (e.g. +91 9631901329).';
  }
  return message;
};

/**
 * Send report image via Twilio WhatsApp Business API (hosts image on Cloudinary first).
 */
const sendViaTwilio = async ({ e164, dataUri, caption }) => {
  const accountSid = cleanEnvValue(process.env.TWILIO_ACCOUNT_SID);
  const authToken = cleanEnvValue(process.env.TWILIO_AUTH_TOKEN);
  const rawFrom = cleanEnvValue(process.env.TWILIO_WHATSAPP_FROM);
  const fromAddress = rawFrom.startsWith('whatsapp:') ? rawFrom : `whatsapp:${rawFrom}`;

  const mediaUrl = await uploadToCloudinary(dataUri, 'smartsplit_reports');

  const params = new URLSearchParams();
  params.append('To', `whatsapp:${e164}`);
  params.append('From', fromAddress);
  if (caption) params.append('Body', caption.slice(0, 1600));
  params.append('MediaUrl', mediaUrl);

  const authHeader = Buffer.from(`${accountSid}:${authToken}`).toString('base64');
  const res = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
    {
      method: 'POST',
      headers: {
        Authorization: `Basic ${authHeader}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: params.toString()
    }
  );

  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new WhatsAppServiceError(formatTwilioErrorMessage(json), {
      statusCode: res.status === 401 ? 502 : 400,
      code: 'TWILIO_SEND_FAILED',
      details: json
    });
  }

  return {
    provider: 'twilio',
    messageId: json?.sid || null,
    status: json?.status || 'queued',
    mediaUrl
  };
};

/**
 * Send an HD financial report image directly to any WhatsApp number server-side.
 */
const sendReportImage = async ({
  phoneNumber,
  countryCode = '+91',
  imageBase64,
  caption = '',
  groupName = 'Group',
  reportId = 'STATEMENT'
}) => {
  const normalized = normalizePhoneNumber(phoneNumber, countryCode);
  const parsedImage = parseImageBase64(imageBase64);
  const status = await getWhatsAppGatewayStatus();

  if (!status.configured) {
    throw new WhatsAppServiceError(
      'Direct WhatsApp Business API gateway is not configured on the server yet. Add Meta WhatsApp Cloud API credentials (WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID) or Twilio WhatsApp credentials to Backend/.env.',
      {
        statusCode: 503,
        code: 'WHATSAPP_NOT_CONFIGURED',
        details: {
          metaEnvVars: ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_TEMPLATE_NAME (optional)'],
          twilioEnvVars: ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_WHATSAPP_FROM']
        }
      }
    );
  }

  let result;
  if (status.provider === 'baileys') {
    result = await baileysService.sendImageViaBaileys({
      digits: normalized.digits,
      buffer: parsedImage.buffer,
      mimeType: parsedImage.mimeType,
      caption
    });
  } else if (status.provider === 'meta') {
    result = await sendViaMetaCloudApi({
      digits: normalized.digits,
      buffer: parsedImage.buffer,
      mimeType: parsedImage.mimeType,
      extension: parsedImage.extension,
      caption,
      reportId,
      groupName
    });
  } else {
    result = await sendViaTwilio({
      e164: normalized.e164,
      dataUri: parsedImage.dataUri,
      caption
    });
  }

  return {
    success: true,
    recipient: normalized.e164,
    provider: result.provider,
    messageId: result.messageId,
    mediaId: result.mediaId || null,
    mediaUrl: result.mediaUrl || null
  };
};

module.exports = {
  WhatsAppServiceError,
  normalizePhoneNumber,
  parseImageBase64,
  getWhatsAppGatewayStatus,
  sendReportImage
};
