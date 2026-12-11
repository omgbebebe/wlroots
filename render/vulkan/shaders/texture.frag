#version 450

layout(set = 0, binding = 0) uniform sampler2D tex;

layout(location = 0) in vec2 uv;
layout(location = 0) out vec4 out_color;

// struct wlr_vk_frag_texture_pcr_data
layout(push_constant, row_major) uniform UBO {
	layout(offset = 80) mat4 matrix;
	float alpha;
	float luminance_multiplier;
	float itm_sdr_nits;
	float itm_target_nits;
	float itm_mode;
	float pq_tonemap_peak;
	float pq_brightness;
} data;

layout (constant_id = 0) const int TEXTURE_TRANSFORM = 0;

// Matches enum wlr_vk_texture_transform
#define TEXTURE_TRANSFORM_IDENTITY 0
#define TEXTURE_TRANSFORM_SRGB 1
#define TEXTURE_TRANSFORM_ST2084_PQ 2
#define TEXTURE_TRANSFORM_GAMMA22 3
#define TEXTURE_TRANSFORM_BT1886 4

float srgb_channel_to_linear(float x) {
	return mix(x / 12.92,
		pow((x + 0.055) / 1.055, 2.4),
		x > 0.04045);
}

vec3 srgb_color_to_linear(vec3 color) {
	return vec3(
		srgb_channel_to_linear(color.r),
		srgb_channel_to_linear(color.g),
		srgb_channel_to_linear(color.b)
	);
}

vec3 pq_color_to_linear(vec3 color) {
	float inv_m1 = 1 / 0.1593017578125;
	float inv_m2 = 1 / 78.84375;
	float c1 = 0.8359375;
	float c2 = 18.8515625;
	float c3 = 18.6875;
	vec3 num = max(pow(color, vec3(inv_m2)) - c1, 0);
	vec3 denom = c2 - c3 * pow(color, vec3(inv_m2));
	return pow(num / denom, vec3(inv_m1));
}

vec3 bt1886_color_to_linear(vec3 color) {
	float Lmin = 0.01;
	float Lmax = 100.0;
	float lb = pow(Lmin, 1.0 / 2.4);
	float lw = pow(Lmax, 1.0 / 2.4);
	float a  = pow(lw - lb, 2.4);
	float b  = lb / (lw - lb);
	vec3 L = a * pow(color + vec3(b), vec3(2.4));
	return (L - Lmin) / (Lmax - Lmin);
}

// Rep. ITU-R BT.2446-1 Method A inverse tone mapping, ported from
// gamescope (src/shaders/colorimetry.h). Input normalized such that
// 1.0 == sdr_nits, output such that 1.0 == target_nits.
// (Duplicated from output.frag; wlroots compiles each shader standalone.)
vec3 bt2446a_inverse_tonemapping(vec3 color, float sdr_nits, float target_nits) {
	const vec3 k_bt2020 = vec3(0.262698338956556, 0.678008765772817, 0.0592928952706273);
	const float k_bt2020_r_helper = 1.47460332208689; // 2 - 2 * k.r
	const float k_bt2020_b_helper = 1.88141420945875; // 2 - 2 * k.b

	const float inverse_gamma = 2.4;
	const float gamma = 1.0 / inverse_gamma;

	color = pow(color, vec3(gamma));

	float y_tmo = dot(color, k_bt2020);
	float c_b_tmo = (color.b - y_tmo) / k_bt2020_b_helper;
	float c_r_tmo = (color.r - y_tmo) / k_bt2020_r_helper;

	if (sdr_nits > 99.0 && sdr_nits < 101.0 && target_nits > 999.0 && target_nits < 1001.0) {
		sdr_nits = 100.0;
		target_nits = 1000.0;

		const float a1 =  1.8712e-5;
		const float b1 = -2.7334e-3;
		const float c1 =  1.3141;
		const float a2 =  2.8305e-6;
		const float b2 = -7.4622e-4;
		const float c2 =  1.2328;

		float yy = 255.0 * y_tmo;
		const float t = 70.0;

		float e = yy <= t ?
			a1 * pow(yy, 2.0) + b1 * yy + c1 :
			a2 * pow(yy, 2.0) + b2 * yy + c2;

		float y_hdr = pow(yy, e);

		float s_c = y_tmo > 0.0 ? 1.075 * (y_hdr / y_tmo) : 1.0;

		float c_b_hdr = c_b_tmo * s_c;
		float c_r_hdr = c_r_tmo * s_c;

		color = vec3(
			clamp(y_hdr + k_bt2020_r_helper * c_r_hdr, 0.0, 1000.0),
			clamp(y_hdr - 0.16455312684366 * c_b_hdr - 0.57135312684366 * c_r_hdr, 0.0, 1000.0),
			clamp(y_hdr + k_bt2020_b_helper * c_b_hdr, 0.0, 1000.0));
		color /= 1000.0;
	} else {
		float y_sdr = y_tmo + max(0.1 * c_r_tmo, 0.0);

		float p_sdr = 1.0 + 32.0 * pow(sdr_nits / 10000.0, gamma);
		float y_c = log(y_sdr * (p_sdr - 1.0) + 1.0) / log(p_sdr);

		float y_p = 0.0;
		const float y_p_0 = y_c / 1.0770;
		const float y_p_2 = (y_c - 0.5000) / 0.5000;
		const float _first = -2.7811;
		const float _sqrt = sqrt(4.83307641 - 4.604 * y_c);
		const float _div = -2.302;
		const float y_p_1 = (_first + _sqrt) / _div;

		if (y_p_0 <= 0.7399) {
			y_p = y_p_0;
		} else if (y_p_1 > 0.7399 && y_p_1 < 0.9909) {
			y_p = y_p_1;
		} else if (y_p_2 >= 0.9909) {
			y_p = y_p_2;
		} else {
			y_p = y_p_1;
		}

		float p_hdr = 1.0 + 32.0 * pow(target_nits / 10000.0, gamma);
		float y = (pow(p_hdr, y_p) - 1.0) / (p_hdr - 1.0);

		float col_scale = 0.0;
		if (y > 0.0) {
			col_scale = y_sdr / (1.1 * y);
		}

		color.b = ((c_b_tmo * k_bt2020_b_helper) / col_scale) + y;
		color.r = ((c_r_tmo * k_bt2020_r_helper) / col_scale) + y;
		color.g = (y - (k_bt2020.r * color.r + k_bt2020.b * color.b)) / k_bt2020.g;

		color = clamp(color, vec3(0.0), vec3(1.0));

		color = pow(color, vec3(inverse_gamma));
	}

	return color;
}

// Luma-only SDR -> HDR expansion (mode 2): full gain through the
// mids, exponential shoulder rolling into target_nits so the top end
// compresses smoothly instead of clipping (pure linear gain) or
// desaturating (bt2446a's chroma handling). Only the luma ratio
// scales RGB — chroma and hue are preserved exactly. Input linear
// BT.2020 normalized such that 1.0 == sdr_nits; output 1.0 ==
// target_nits.
vec3 hdr_luma_curve(vec3 color, float sdr_nits, float target_nits) {
	const vec3 k_bt2020 = vec3(0.262698338956556, 0.678008765772817, 0.0592928952706273);
	float y = dot(color, k_bt2020);
	float gain = target_nits / sdr_nits;
	float knee = 0.75;
	float cap = gain * 0.98;
	float y_out;
	if (y <= knee) {
		y_out = y * gain;
	} else {
		float yk = knee * gain;
		float t = cap - yk;
		y_out = cap - t * exp(-(y - knee) * gain / t);
	}
	float scale = y > 1e-5 ? y_out / y : gain;
	return color * scale;
}

void main() {
	vec4 in_color = textureLod(tex, uv, 0);

	// Convert from pre-multiplied alpha to straight alpha
	float alpha = in_color.a;
	vec3 rgb;
	if (alpha == 0) {
		rgb = vec3(0);
	} else {
		rgb = in_color.rgb / alpha;
	}

	if (TEXTURE_TRANSFORM != TEXTURE_TRANSFORM_IDENTITY) {
		rgb = max(rgb, vec3(0));
	}
	if (TEXTURE_TRANSFORM == TEXTURE_TRANSFORM_SRGB) {
		rgb = srgb_color_to_linear(rgb);
	} else if (TEXTURE_TRANSFORM == TEXTURE_TRANSFORM_ST2084_PQ) {
		rgb = pq_color_to_linear(rgb);
	} else if (TEXTURE_TRANSFORM == TEXTURE_TRANSFORM_GAMMA22) {
		rgb = pow(rgb, vec3(2.2));
	} else if (TEXTURE_TRANSFORM == TEXTURE_TRANSFORM_BT1886) {
		rgb = bt1886_color_to_linear(rgb);
	}

	rgb *= data.luminance_multiplier;

	rgb = mat3(data.matrix) * rgb;

	// Prototype (SDR->HDR ITM): expand SDR linear color into HDR terms.
	// rgb is blend-buffer scale (1.0 == SDR white == 203 cd/m², the PQ
	// reference white wlroots maps SDR white to) in sRGB primaries (the
	// texture-pass matrix always targets sRGB). The blend buffer must
	// STAY in sRGB primaries — the output pass converts to the output
	// primaries exactly once. bt2446a and the luma curve use BT.2020
	// coefficients internally, so those paths convert forth and back;
	// the boost path is a pure gain and gamut-agnostic.
	const mat3 srgb_to_bt2020 = mat3(
		0.6274, 0.0691, 0.0164,
		0.3293, 0.9195, 0.0880,
		0.0433, 0.0114, 0.8956);
	const mat3 bt2020_to_srgb = mat3(
		1.6605, -0.1246, -0.0182,
		-0.5877, 1.1329, -0.1006,
		-0.0729, -0.0083, 1.1187);
	if (data.itm_target_nits > 0.0) {
		if (data.itm_mode > 1.5) {
			vec3 c = srgb_to_bt2020 * rgb;
			c = hdr_luma_curve(c * (203.0 / data.itm_sdr_nits),
				data.itm_sdr_nits, data.itm_target_nits)
				* (data.itm_target_nits / 203.0);
			rgb = bt2020_to_srgb * c;
		} else if (data.itm_mode > 0.5) {
			// Linear luminance boost (KWin sdrbrightness-style): pure
			// gain, hue and saturation preserved by construction. Input
			// is blend scale (1.0 == sdr_nits cd/m²); gain maps SDR
			// white to target_nits. Values beyond target clip in the
			// PQ encoder — same behavior as KWin's SDR overdrive.
			rgb *= data.itm_target_nits / data.itm_sdr_nits;
		} else {
			vec3 c = srgb_to_bt2020 * rgb;
			c = bt2446a_inverse_tonemapping(c * (203.0 / data.itm_sdr_nits),
				data.itm_sdr_nits, data.itm_target_nits) * (data.itm_target_nits / 203.0);
			rgb = bt2020_to_srgb * c;
		}
	}

	// Prototype (PQ brightness): scale absolute PQ luminance so the
	// compositor's brightness control also dims native HDR content.
	if (data.pq_brightness > 0.0 && data.pq_brightness != 1.0) {
		rgb *= data.pq_brightness;
	}

	// Prototype (PQ tone mapping): rgb is blend space (sRGB primaries,
	// 1.0 == 203 cd/m²) holding absolute PQ content. Exponential luma
	// shoulder: identity below 75% of the panel peak, smooth compression
	// into the peak above it. The ratio scale preserves hue and
	// saturation; near-peak gradation survives instead of hitting the
	// panel's hard internal roll-off.
	if (data.pq_tonemap_peak > 0.0) {
		const vec3 k709 = vec3(0.2126, 0.7152, 0.0722);
		float y = dot(rgb, k709);
		float peak = data.pq_tonemap_peak / 203.0;
		float knee = peak * 0.75;
		if (y > knee) {
			float t = peak - knee;
			float y_out = knee + t * (1.0 - exp(-(y - knee) / t));
			rgb *= y_out / y;
		}
	}

	// Back to pre-multiplied alpha
	out_color = vec4(rgb * alpha, alpha);

	out_color *= data.alpha;
}
