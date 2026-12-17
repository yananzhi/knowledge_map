export const HIGHLIGHT_STYLE = `
@keyframes node-pulse {
  0% { stroke-width: 2.5; stroke-opacity: 1; }
  50% { stroke-width: 6; stroke-opacity: 0.6; }
  100% { stroke-width: 2.5; stroke-opacity: 1; }
}
.node-highlight .node-rect {
  animation: node-pulse 0.33s ease-in-out 3;
  stroke: #ff9800 !important;
}
@keyframes node-appear {
  0% { opacity: 0; }
  100% { opacity: 1; }
}
.node-appear {
  animation: node-appear 0.3s ease-out forwards;
}
@keyframes link-appear {
  0% { opacity: 0; }
  100% { opacity: 1; }
}
.link-appear {
  animation: link-appear 0.3s ease-out forwards;
}
@keyframes node-exit {
  0% { opacity: 1; }
  100% { opacity: 0; }
}
.node-exit {
  animation: node-exit 0.2s ease-out forwards;
}
@keyframes link-exit {
  0% { opacity: 1; }
  100% { opacity: 0; }
}
.link-exit {
  animation: link-exit 0.2s ease-out forwards;
}
`;
