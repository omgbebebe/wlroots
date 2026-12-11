#version 450

layout (input_attachment_index = 0, set = 0, binding = 0) uniform subpassInput in_color;

layout(set = 1, binding = 0) uniform sampler3D lut_3d;

layout(location = 0) in vec2 uv;
layout(location = 0) out vec4 out_color;

/* struct wlr_vk_frag_output_pcr_data */
layout(push_constant, row_major) uniform UBO {
	layout(offset = 80) mat4 matrix;
	float lut_3d_offset;
	float lut_3d_scale;
	float itm_sdr_nits;
	float itm_target_nits;
	float capture_gain;
} data;

layout (constant_id = 0) const int OUTPUT_TRANSFORM = 0;

// Matches enum wlr_vk_output_transform
#define OUTPUT_TRANSFORM_IDENTITY 0
#define OUTPUT_TRANSFORM_INVERSE_SRGB 1
#define OUTPUT_TRANSFORM_INVERSE_ST2084_PQ 2
#define OUTPUT_TRANSFORM_LUT_3D 3
#define OUTPUT_TRANSFORM_INVERSE_GAMMA22 4
#define OUTPUT_TRANSFORM_INVERSE_BT1886 5
#define OUTPUT_TRANSFORM_INVERSE_ST2084_PQ_ITM 6

float linear_channel_to_srgb(float x) {
	return max(min(x * 12.92, 0.04045), 1.055 * pow(x, 1. / 2.4) - 0.055);
}

vec3 linear_color_to_srgb(vec3 color) {
	return vec3(
		linear_channel_to_srgb(color.r),
		linear_channel_to_srgb(color.g),
		linear_channel_to_srgb(color.b)
	);
}

vec3 linear_color_to_pq(vec3 color) {
	// H.273 TransferCharacteristics code point 16
	float c1 = 0.8359375;
	float c2 = 18.8515625;
	float c3 = 18.6875;
	float m = 78.84375;
	float n = 0.1593017578125;
	vec3 pow_n = pow(clamp(color, vec3(0), vec3(1)), vec3(n));
	return pow((vec3(c1) + c2 * pow_n) / (vec3(1) + c3 * pow_n), vec3(m));
}

vec3 linear_color_to_bt1886(vec3 color) {
	float Lmin = 0.01;
	float Lmax = 100.0;
	float lb = pow(Lmin, 1.0 / 2.4);
	float lw = pow(Lmax, 1.0 / 2.4);
	float a  = pow(lw - lb, 2.4);
	float b  = lb / (lw - lb);
	vec3 L = color * (Lmax - Lmin) + vec3(Lmin);
	return pow(L / a, vec3(1.0 / 2.4)) - vec3(b);
}

// Rep. ITU-R BT.2446-1 Method A inverse tone mapping, ported from
// gamescope (src/shaders/colorimetry.h, bt2446a_inverse_tonemapping).
// Input is normalized such that 1.0 == sdr_nits, output such that
// 1.0 == target_nits.
vec3 bt2446a_inverse_tonemapping(vec3 color, float sdr_nits, float target_nits) {
	const vec3 k_bt2020 = vec3(0.262698338956556, 0.678008765772817, 0.0592928952706273);
	const float k_bt2020_r_helper = 1.47460332208689; // 2 - 2 * k.r
	const float k_bt2020_b_helper = 1.88141420945875; // 2 - 2 * k.b

	// gamma
	const float inverse_gamma = 2.4;
	const float gamma = 1.0 / inverse_gamma;

	// RGB -> R'G'B' gamma compression
	color = pow(color, vec3(gamma));

	// Rec. ITU-R BT.2020-2 Table 4
	float y_tmo = dot(color, k_bt2020);
	float c_b_tmo = (color.b - y_tmo) / k_bt2020_b_helper;
	float c_r_tmo = (color.r - y_tmo) / k_bt2020_r_helper;

	// fast path as per Rep. ITU-R BT.2446-1 Table 4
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
		// adjusted luma component (inverse)
		float y_sdr = y_tmo + max(0.1 * c_r_tmo, 0.0);

		// Tone mapping step 3 (inverse)
		float p_sdr = 1.0 + 32.0 * pow(sdr_nits / 10000.0, gamma);
		float y_c = log(y_sdr * (p_sdr - 1.0) + 1.0) / log(p_sdr);

		// Tone mapping step 2 (inverse)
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
			// y_p_1 sometimes lands outside the valid range from float
			// inaccuracies; error is small enough (< 0.001)
			y_p = y_p_1;
		}

		// Tone mapping step 1 (inverse)
		float p_hdr = 1.0 + 32.0 * pow(target_nits / 10000.0, gamma);
		float y = (pow(p_hdr, y_p) - 1.0) / (p_hdr - 1.0);

		// Colour scaling function
		float col_scale = 0.0;
		if (y > 0.0) {
			col_scale = y_sdr / (1.1 * y);
		}

		// Colour difference signals (inverse) and luma (inverse)
		color.b = ((c_b_tmo * k_bt2020_b_helper) / col_scale) + y;
		color.r = ((c_r_tmo * k_bt2020_r_helper) / col_scale) + y;
		color.g = (y - (k_bt2020.r * color.r + k_bt2020.b * color.b)) / k_bt2020.g;

		// safety
		color = clamp(color, vec3(0.0), vec3(1.0));

		// R'G'B' gamma expansion; result is normalized such that
		// 1.0 == target_nits (matches the fast path's contract)
		color = pow(color, vec3(inverse_gamma));
	}

	return color;
}

// SDR -> HDR expansion (BT.2446-1 Method A ITM), applied to absolute
// scene-linear values where 1.0 == 10000 cd/m² (wlroots' PQ convention).
// The blend buffer is sRGB-primaries (texture-pass matrix targets sRGB)
// but the PQ output is tagged BT.2020 — widen the gamut first, same as
// the per-surface texture path.
const mat3 srgb_to_bt2020 = mat3(
	0.6274, 0.0691, 0.0164,
	0.3293, 0.9195, 0.0880,
	0.0433, 0.0114, 0.8956);

vec3 hdr_itm(vec3 color, float sdr_nits, float target_nits) {
	color = srgb_to_bt2020 * color * (10000.0 / sdr_nits);
	color = bt2446a_inverse_tonemapping(color, sdr_nits, target_nits);
	return color * (target_nits / 10000.0);
}

void main() {
	vec4 in_color = subpassLoad(in_color).rgba;

	// Convert from pre-multiplied alpha to straight alpha
	float alpha = in_color.a;
	vec3 rgb;
	if (alpha == 0) {
		rgb = vec3(0);
	} else {
		rgb = in_color.rgb / alpha;
	}

	rgb = mat3(data.matrix) * rgb;

	if (OUTPUT_TRANSFORM != OUTPUT_TRANSFORM_IDENTITY) {
		rgb = max(rgb, vec3(0));
	}

	// HDR->SDR capture tone-map: the sampled PQ frame carries absolute
	// luminance (1.0 == 10000 cd/m²) with SDR white sitting at the PQ
	// reference — or at the ITM target when SDR->HDR expansion ran.
	// Scale SDR white back to 1.0 so the sRGB encode below reproduces
	// the original SDR colorimetry, and roll genuine HDR highlights off
	// softly instead of clipping them at the 8-bit ceiling.
	if (data.capture_gain > 0.0) {
		rgb = max(rgb * data.capture_gain, vec3(0));
		rgb = mix(rgb, 2.0 - 1.0 / max(rgb, vec3(1e-4)), step(vec3(1.0), rgb));
	}
	if (OUTPUT_TRANSFORM == OUTPUT_TRANSFORM_LUT_3D) {
		// Apply 3D LUT
		vec3 pos = data.lut_3d_offset + rgb * data.lut_3d_scale;
		rgb = texture(lut_3d, pos).rgb;
	} else if (OUTPUT_TRANSFORM == OUTPUT_TRANSFORM_INVERSE_ST2084_PQ
			|| OUTPUT_TRANSFORM == OUTPUT_TRANSFORM_INVERSE_ST2084_PQ_ITM) {
		if (OUTPUT_TRANSFORM == OUTPUT_TRANSFORM_INVERSE_ST2084_PQ_ITM) {
			rgb = hdr_itm(rgb, data.itm_sdr_nits, data.itm_target_nits);
		}
		rgb = linear_color_to_pq(rgb);
	} else if (OUTPUT_TRANSFORM == OUTPUT_TRANSFORM_INVERSE_SRGB) {
		// Produce sRGB encoded values
		rgb = linear_color_to_srgb(rgb);
	} else if (OUTPUT_TRANSFORM == OUTPUT_TRANSFORM_INVERSE_GAMMA22) {
		rgb = pow(rgb, vec3(1. / 2.2));
	} else if (OUTPUT_TRANSFORM == OUTPUT_TRANSFORM_INVERSE_BT1886) {
		rgb = linear_color_to_bt1886(rgb);
	}

	// Back to pre-multiplied alpha
	out_color = vec4(rgb * alpha, alpha);
}
