// Internal helper for HDR->SDR capture conversion (prototype).
//
// Captures of a PQ output copy the swapchain buffer, which carries PQ
// code values with SDR white at the PQ reference luminance (or at the
// ITM target nits when SDR->HDR expansion ran). Delivering those values
// to 8-bit clients raw is what makes screenshots washed out on an HDR
// desktop. This header converts CPU-side: read the source back in its
// native 10-bit format (a pure numeric copy), then PQ-decode, restore
// SDR white, de-boost the ITM gain and sRGB-encode into the 8-bit
// target. No new GPU paths are involved, so the shm capture path stays
// exactly as well-trodden as upstream's readback blit.
//
// WLR_HDR_CAPTURE_TONEMAP=0 disables the conversion (gain 0); callers
// are expected to fall back to their legacy copy path then.

#ifndef TYPES_CAPTURE_SDR_TONEMAP_H
#define TYPES_CAPTURE_SDR_TONEMAP_H

#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <drm_fourcc.h>
#include <wlr/types/wlr_buffer.h>

static inline uint32_t capture_buffer_format(const struct wlr_buffer *buffer) {
	struct wlr_dmabuf_attributes dmabuf;
	if (wlr_buffer_get_dmabuf((struct wlr_buffer *)buffer, &dmabuf)) {
		return dmabuf.format;
	}
	struct wlr_shm_attributes shm;
	if (wlr_buffer_get_shm((struct wlr_buffer *)buffer, &shm)) {
		return shm.format;
	}
	return DRM_FORMAT_INVALID;
}

// True when the source is a 10-bit (PQ) frame and the target an 8-bit
// buffer, i.e. when delivering the values raw would hand PQ codes to
// the client.
static inline bool capture_needs_sdr_tonemap(uint32_t src_format, uint32_t dst_format) {
	switch (src_format) {
	case DRM_FORMAT_XRGB2101010:
	case DRM_FORMAT_XBGR2101010:
	case DRM_FORMAT_ARGB2101010:
	case DRM_FORMAT_ABGR2101010:
		break;
	default:
		return false;
	}
	switch (dst_format) {
	case DRM_FORMAT_XRGB8888:
	case DRM_FORMAT_XBGR8888:
	case DRM_FORMAT_ARGB8888:
	case DRM_FORMAT_ABGR8888:
		return true;
	default:
		return false;
	}
}

// True for the 10-bit formats a PQ output swapchain runs.
static inline bool capture_is_10bit(uint32_t format) {
	switch (format) {
	case DRM_FORMAT_XRGB2101010:
	case DRM_FORMAT_XBGR2101010:
	case DRM_FORMAT_ARGB2101010:
	case DRM_FORMAT_ABGR2101010:
		return true;
	default:
		return false;
	}
}

// Linear gain restoring the PQ reference luminance to SDR white
// (1.0 == SDR white), or 0 when disabled. Mirrors the ITM state (env +
// $XDG_RUNTIME_DIR/wlr-hdr-itm.conf live-tuning file) so the capture
// inverts exactly what the output stage applied: with SDR->HDR
// expansion active, SDR white sits at the ITM target nits; otherwise at
// the 203 cd/m² PQ reference.
static inline float capture_sdr_gain(void) {
	const char *env = getenv("WLR_HDR_CAPTURE_TONEMAP");
	if (env != NULL && (env[0] == '\0' || strcmp(env, "0") == 0)) {
		return 0.0f;
	}

	float white_nits = 203.0f;
	const char *itm_env = getenv("WLR_HDR_ITM_ENABLE");
	bool itm_active = itm_env != NULL && itm_env[0] != '\0'
		&& strcmp(itm_env, "0") != 0;
	const char *tgt_env = getenv("WLR_HDR_ITM_TARGET_NITS");
	if (tgt_env != NULL && tgt_env[0] != '\0') {
		white_nits = strtof(tgt_env, NULL);
	}

	const char *runtime_dir = getenv("XDG_RUNTIME_DIR");
	if (runtime_dir != NULL) {
		char path[512];
		snprintf(path, sizeof(path), "%s/wlr-hdr-itm.conf", runtime_dir);
		struct stat st;
		if (stat(path, &st) == 0) {
			FILE *f = fopen(path, "r");
			if (f != NULL) {
				char line[128];
				while (fgets(line, sizeof(line), f) != NULL) {
					char *eq = strchr(line, '=');
					if (eq == NULL) {
						continue;
					}
					*eq = '\0';
					char *value = eq + 1;
					char *nl = strchr(value, '\n');
					if (nl != NULL) {
						*nl = '\0';
					}
					if (strcmp(line, "enable") == 0) {
						itm_active = strcmp(value, "0") != 0;
					} else if (strcmp(line, "target_nits") == 0) {
						float v = strtof(value, NULL);
						if (v > 0) {
							white_nits = v;
						}
					}
				}
				fclose(f);
			}
		}
	}

	if (!itm_active) {
		white_nits = 203.0f;
	}
	if (white_nits <= 0) {
		return 0.0f;
	}
	return 10000.0f / white_nits;
}

// ST2084 PQ decode, input/output normalized to 1.0 == 10000 cd/m².
static inline float capture_pq_decode(float code) {
	const float m1 = 0.1593017578125f, m2 = 78.84375f;
	const float c1 = 0.8359375f, c2 = 18.8515625f, c3 = 18.6875f;
	float cp = powf(fmaxf(code, 1e-10f), 1.0f / m2);
	float p = fmaxf(cp - c1, 0.0f) / (c2 - c3 * cp);
	return powf(p, 1.0f / m1);
}

static inline float capture_srgb_encode(float lin) {
	if (lin <= 0.0f) {
		return 0.0f;
	}
	if (lin <= 0.0031308f) {
		return lin * 12.92f;
	}
	return 1.055f * powf(lin, 1.0f / 2.4f) - 0.055f;
}

// Convert one 10-bit PQ frame to an 8-bit target row by row. width and
// height describe both frames. Returns false when the formats are not
// supported (caller falls back to the legacy copy).
static inline bool capture_sdr_tonemap_convert(void *dst, uint32_t dst_format,
		size_t dst_stride, const void *src, uint32_t src_format,
		uint32_t width, uint32_t height) {
	bool src_x = src_format == DRM_FORMAT_XRGB2101010 ||
		src_format == DRM_FORMAT_ARGB2101010;
	bool dst_x = dst_format == DRM_FORMAT_XRGB8888 ||
		dst_format == DRM_FORMAT_ARGB8888;
	if (!src_x && src_format != DRM_FORMAT_XBGR2101010 &&
			src_format != DRM_FORMAT_ABGR2101010) {
		return false;
	}
	if (!dst_x && dst_format != DRM_FORMAT_XBGR8888 &&
			dst_format != DRM_FORMAT_ABGR8888) {
		return false;
	}

	float gain = capture_sdr_gain();
	if (gain <= 0.0f) {
		return false;
	}

	// Per-channel curve: 10-bit PQ code -> 8-bit sRGB. The pipeline is
	// per-channel (no gamut matrix — same as the legacy copy path);
	// above SDR white a soft shoulder compresses genuine HDR highlights.
	uint8_t lut[1024];
	for (int i = 0; i < 1024; i++) {
		float lin = capture_pq_decode(i / 1023.0f) * gain;
		if (lin > 1.0f) {
			lin = 2.0f - 1.0f / lin;
		}
		float v = capture_srgb_encode(lin) * 255.0f + 0.5f;
		lut[i] = v > 255.0f ? 255 : (uint8_t)v;
	}

	for (uint32_t y = 0; y < height; y++) {
		const uint32_t *s = (const uint32_t *)((const char *)src + y * width * 4);
		uint32_t *d = (uint32_t *)((char *)dst + y * dst_stride);
		for (uint32_t x = 0; x < width; x++) {
			uint32_t px = s[x];
			uint8_t c0 = lut[(px >> 20) & 0x3ff]; // R for XR*, B for XB*
			uint8_t c1 = lut[(px >> 10) & 0x3ff];
			uint8_t c2 = lut[px & 0x3ff];         // B for XR*, R for XB*
			uint8_t r = src_x == dst_x ? c0 : c2;
			uint8_t b = src_x == dst_x ? c2 : c0;
			d[x] = (dst_format == DRM_FORMAT_ARGB8888 ||
					dst_format == DRM_FORMAT_ABGR8888 ? 0xff000000u : 0u) |
				((uint32_t)r << 16) | ((uint32_t)c1 << 8) | b;
		}
	}
	return true;
}

#endif