<script lang="ts">
  interface Props {
    size?: number
  }
  const { size = 28 }: Props = $props()
  const uid = $props.id()
  const gradientId = `sesame-mail-tile-${uid}`
</script>

<svg
  width={size}
  height={size}
  viewBox="0 0 512 512"
  role="img"
  aria-label="Sesame Mail"
  class="sesame-mail-mark"
>
  <defs>
    <linearGradient id={gradientId} x1="256" y1="42" x2="256" y2="470" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#F2CE6C" />
      <stop offset="100%" stop-color="#E2B03C" />
    </linearGradient>
  </defs>
  <path
    fill={`url(#${gradientId})`}
    d="M162 42H350A120 120 0 0 1 470 162V350A120 120 0 0 1 350 470H162A120 120 0 0 1 42 350V162A120 120 0 0 1 162 42Z"
  />
  <path
    fill="#F8E2A0"
    fill-opacity="0.38"
    fill-rule="evenodd"
    d="M162 50H350A112 112 0 0 1 462 162V350A112 112 0 0 1 350 462H162A112 112 0 0 1 50 350V162A112 112 0 0 1 162 50ZM162 55A107 107 0 0 0 55 162V350A107 107 0 0 0 162 457H350A107 107 0 0 0 457 350V162A107 107 0 0 0 350 55Z"
  />
  <path
    fill="#2E4735"
    d="M116 195.2L241.6 289.4A24 24 0 0 0 270.4 289.4L396 195.2V328A28 28 0 0 1 368 356H144A28 28 0 0 1 116 328Z"
  />
  <path
    fill="#395642"
    d="M124.2 347.8L212 267.2L241.6 289.4A24 24 0 0 0 270.4 289.4L300 267.2L387.8 347.8A28 28 0 0 1 368 356H144A28 28 0 0 1 124.2 347.8Z"
  />
  <path
    fill="#23372A"
    d="M144 156H368A28 28 0 0 1 391.4 168.6L265.6 263.0A16 16 0 0 1 246.4 263.0L120.6 168.6A28 28 0 0 1 144 156Z"
  />
</svg>
