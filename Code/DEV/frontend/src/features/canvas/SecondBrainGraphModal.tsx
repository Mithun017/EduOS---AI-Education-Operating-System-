import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  X,
  Network,
  Sparkles,
  RefreshCw,
  Search,
  ArrowRight,
  BookOpen,
  Info,
  RotateCcw,
  ZoomIn,
  ZoomOut,
  Play,
  Pause,
  Compass,
  CheckCircle2,
  Circle,
  CheckSquare,
  Trophy,
  FileText,
  Presentation,
  Image as ImageIcon,
  Download,
  Copy,
  Check,
  Plus,
  Trash2,
  ExternalLink,
  Send,
} from 'lucide-react';
import { useEduOSStore } from '../../store/store';
import {
  fetch3DKnowledgeGraph,
  generateTeacherResources,
  generatePptOutline,
  downloadTeacherPptx,
  fetchTopicImages,
  type TeacherResourcesResponse,
  type PptSlideItem,
  type FetchedImagesResponse,
} from '../../lib/api';

interface Node3D {
  id: string;
  label: string;
  type: 'core' | 'branch' | 'math' | 'component' | 'application';
  summary: string;
  x: number;
  y: number;
  z: number;
  projX?: number;
  projY?: number;
  projScale?: number;
  tier: number;
}

interface Edge3D {
  from: string;
  to: string;
  relation: string;
}

interface RoadmapSubItem {
  id: string;
  title: string;
  type?: 'recommended' | 'alternative' | 'optional';
  summary?: string;
}

interface RoadmapSection {
  id: string;
  title: string;
  type?: 'recommended' | 'alternative' | 'optional';
  summary?: string;
  sub_items?: RoadmapSubItem[];
}

interface RoadmapPhase {
  id: string;
  phase_number: number;
  title: string;
  duration: string;
  status: string;
  summary: string;
  key_topics: string[];
  milestone_project: string;
  sections?: RoadmapSection[];
}

interface RoadmapData {
  total_duration: string;
  phases: RoadmapPhase[];
}

interface GraphData3D {
  topic: string;
  nodes: Node3D[];
  edges: Edge3D[];
  roadmap?: RoadmapData;
}

interface SecondBrainGraphModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialTopic?: string;
}

export const SecondBrainGraphModal: React.FC<SecondBrainGraphModalProps> = ({
  isOpen,
  onClose,
  initialTopic,
}) => {
  const { user, queueBoardObject } = useEduOSStore();
  const [topicInput, setTopicInput] = useState(initialTopic || '');
  const [detailsInput, setDetailsInput] = useState('');
  const [graphData, setGraphData] = useState<GraphData3D | null>(null);
  const [selectedNode, setSelectedNode] = useState<Node3D | null>(null);
  const [hoveredNode, setHoveredNode] = useState<Node3D | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);

  // View mode state (Roadmap, Teaching Content, PPT Maker, Images & Refs, 3D Graph)
  const [modalView, setModalView] = useState<'roadmap' | 'content' | 'ppt' | 'images' | 'graph'>('roadmap');

  // Teaching Content State
  const [teachingContent, setTeachingContent] = useState<TeacherResourcesResponse | null>(null);
  const [isGeneratingContent, setIsGeneratingContent] = useState(false);
  const [copiedContent, setCopiedContent] = useState(false);

  // PPT Maker State
  const [pptTitle, setPptTitle] = useState('');
  const [pptSubtitle, setPptSubtitle] = useState('EduOS Classroom Lecture Deck');
  const [pptSlides, setPptSlides] = useState<PptSlideItem[]>([]);
  const [pptSlideCount, setPptSlideCount] = useState<number>(6);
  const [isGeneratingPpt, setIsGeneratingPpt] = useState(false);
  const [isDownloadingPpt, setIsDownloadingPpt] = useState(false);

  // Images & References State
  const [fetchedMedia, setFetchedMedia] = useState<FetchedImagesResponse | null>(null);
  const [isFetchingImages, setIsFetchingImages] = useState(false);
  const [sentFeedback, setSentFeedback] = useState<string | null>(null);

  // Interactive Roadmap Checkbox Progress State
  const [completedNodeIds, setCompletedNodeIds] = useState<Set<string>>(new Set());
  const [selectedRoadmapItem, setSelectedRoadmapItem] = useState<{
    id: string;
    title: string;
    type?: string;
    summary: string;
    phaseTitle?: string;
    project?: string;
  } | null>(null);

  // Toggle completion of any roadmap node
  const toggleNodeCompletion = (id: string, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    setCompletedNodeIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  // Helper to extract all node IDs for global completion calculation
  const getAllRoadmapNodeIds = (): string[] => {
    if (!graphData?.roadmap?.phases) return [];
    const ids: string[] = [];
    graphData.roadmap.phases.forEach((phase) => {
      ids.push(phase.id);
      (phase.sections || []).forEach((sec) => {
        ids.push(sec.id);
        (sec.sub_items || []).forEach((item) => {
          ids.push(item.id);
        });
      });
    });
    return ids;
  };

  const allRoadmapIds = getAllRoadmapNodeIds();
  const completedCount = allRoadmapIds.filter((id) => completedNodeIds.has(id)).length;
  const totalRoadmapNodes = allRoadmapIds.length || 1;
  const completionPercentage = Math.round((completedCount / totalRoadmapNodes) * 100);

  const handleMarkAllCompleted = () => {
    setCompletedNodeIds(new Set(allRoadmapIds));
  };

  const handleResetProgress = () => {
    setCompletedNodeIds(new Set());
  };

  // 3D Interactive Controls State (X, Y, Z Axis)
  const [autoRotate, setAutoRotate] = useState(true);
  const [rotX, setRotX] = useState(0.25);
  const [rotY, setRotY] = useState(0.4);
  const [panX, setPanX] = useState(0);
  const [panY, setPanY] = useState(0);
  const [zoomLevel, setZoomLevel] = useState(1.0);
  const [isDragging, setIsDragging] = useState(false);
  const [isPanning, setIsPanning] = useState(false);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });

  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  // Reset X, Y, Z camera view to default
  const handleReset3DView = () => {
    setRotX(0.25);
    setRotY(0.4);
    setPanX(0);
    setPanY(0);
    setZoomLevel(1.0);
  };

  // Generate Multi-Tier Dense 3D Graph Structure via AI
  const generateGraphForTopic = async (topicName: string, detailsText: string = detailsInput) => {
    const clean = topicName.trim();
    if (!clean) return;
    setIsGenerating(true);
    setSelectedNode(null);
    setSelectedRoadmapItem(null);

    try {
      // Query backend AI Orchestrator for dynamic 3D Knowledge Graph & Roadmap
      const data = await fetch3DKnowledgeGraph(user?.token || '', clean, detailsText.trim() || undefined);
      if (data && data.nodes && data.nodes.length > 0) {
        setGraphData(data);
        setSelectedNode(data.nodes[0]);
      } else {
        throw new Error("Empty AI graph output");
      }
    } catch (err) {
      console.warn("Generating 3D knowledge graph fallback.", err);
      const coreId = 'core-0';
      const fallbackNodes: Node3D[] = [
        { id: coreId, label: clean, type: 'core', summary: `Core concept analysis for ${clean}.`, x: 0, y: 0, z: 0, tier: 0 },
        { id: 't1-0', label: 'Core Foundations', type: 'branch', summary: `Foundational principles of ${clean}.`, x: -230, y: 80, z: 120, tier: 1 },
        { id: 't1-1', label: 'Core Mechanics', type: 'branch', summary: `Primary workflows and mechanisms of ${clean}.`, x: 230, y: -80, z: -120, tier: 1 },
        { id: 't1-2', label: 'Analysis & Models', type: 'math', summary: `Theoretical formulations and models of ${clean}.`, x: 140, y: 200, z: -220, tier: 1 },
        { id: 't1-3', label: 'Real-World Applications', type: 'component', summary: `Practical applications of ${clean}.`, x: -140, y: -200, z: 220, tier: 1 },
      ];

      const fallbackEdges: Edge3D[] = [
        { from: coreId, to: 't1-0', relation: 'defines' },
        { from: coreId, to: 't1-1', relation: 'executes' },
        { from: coreId, to: 't1-2', relation: 'models' },
        { from: coreId, to: 't1-3', relation: 'applies' },
      ];

      setGraphData({ topic: clean, nodes: fallbackNodes, edges: fallbackEdges });
      setSelectedNode(fallbackNodes[0]);
    } finally {
      setIsGenerating(false);
    }
  };

  const generateTeachingContentForTopic = async (targetTopic: string, detailsText: string = detailsInput) => {
    const clean = targetTopic.trim();
    if (!clean) return;
    setIsGeneratingContent(true);
    try {
      const data = await generateTeacherResources(
        user?.token || '',
        clean,
        'Undergraduate / High School Class',
        50,
        detailsText.trim() || undefined
      );
      setTeachingContent(data);
    } catch (e) {
      console.error('Failed to generate teaching content', e);
    } finally {
      setIsGeneratingContent(false);
    }
  };

  const generatePptForTopic = async (targetTopic: string, detailsText: string = detailsInput) => {
    const clean = targetTopic.trim();
    if (!clean) return;
    setIsGeneratingPpt(true);
    try {
      const data = await generatePptOutline(user?.token || '', clean, pptSlideCount, detailsText.trim() || undefined);
      setPptTitle(data.title || clean);
      setPptSubtitle(data.subtitle || 'EduOS Classroom Lecture Deck');
      setPptSlides(Array.isArray(data.slides) ? data.slides : []);
    } catch (e) {
      console.error('Failed to generate PPT outline', e);
    } finally {
      setIsGeneratingPpt(false);
    }
  };

  const handleDownloadPptx = async () => {
    if (!pptSlides.length) return;
    setIsDownloadingPpt(true);
    try {
      const blob = await downloadTeacherPptx(
        user?.token || '',
        pptTitle || topicInput,
        pptSubtitle || 'EduOS — Teacher Resource Studio',
        pptSlides
      );
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const safeName = (pptTitle || topicInput || 'EduOS_Deck').replace(/[^a-zA-Z0-9_-]+/g, '_');
      a.download = `${safeName}.pptx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      console.error('PPTX download failed', e);
    } finally {
      setIsDownloadingPpt(false);
    }
  };

  const fetchImagesForTopic = async (targetTopic: string, detailsText: string = detailsInput) => {
    const clean = targetTopic.trim();
    if (!clean) return;
    setIsFetchingImages(true);
    try {
      const data = await fetchTopicImages(user?.token || '', clean, 6, detailsText.trim() || undefined);
      setFetchedMedia(data);
    } catch (e) {
      console.error('Failed to fetch images', e);
    } finally {
      setIsFetchingImages(false);
    }
  };

  const handlePrimaryGenerate = () => {
    if (!topicInput.trim()) return;
    if (modalView === 'content') return generateTeachingContentForTopic(topicInput, detailsInput);
    if (modalView === 'ppt') return generatePptForTopic(topicInput, detailsInput);
    if (modalView === 'images') return fetchImagesForTopic(topicInput, detailsInput);
    return generateGraphForTopic(topicInput, detailsInput);
  };

  const sendSummaryToWhiteboard = (title: string, summary: string, keyPoints: string[]) => {
    queueBoardObject({
      id: `obj-${crypto.randomUUID()}`,
      type: 'formula',
      geometry_json: JSON.stringify({
        card_type: 'ocr_note',
        title,
        content_type: 'teaching_note',
        transcription: keyPoints.join('\n• '),
        summary,
        concepts: keyPoints.slice(0, 4),
        x: 120,
        y: 80,
        w: 520,
        h: 360,
      }),
    });
    setSentFeedback('Sent to Whiteboard!');
    setTimeout(() => setSentFeedback(null), 2000);
  };

  const sendImageToWhiteboard = (imageUrl: string, description: string) => {
    queueBoardObject({
      id: `obj-${crypto.randomUUID()}`,
      type: 'image',
      geometry_json: JSON.stringify({
        src: imageUrl,
        name: description || topicInput,
        x: 120,
        y: 80,
        w: 480,
        h: 340,
        strokes: [],
      }),
    });
    setSentFeedback('Image added to Whiteboard!');
    setTimeout(() => setSentFeedback(null), 2000);
  };

  useEffect(() => {
    if (isOpen && initialTopic && initialTopic.trim()) {
      setTopicInput(initialTopic.trim());
      void generateGraphForTopic(initialTopic.trim(), detailsInput);
    }
  }, [isOpen, initialTopic]);

  // 3D Canvas Render Loop (Constellation Web Mesh)
  useEffect(() => {
    if (!isOpen || modalView !== 'graph' || !graphData || !canvasRef.current) return;

    let animId: number;
    let localRotY = rotY;

    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const syncCanvasSize = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const targetW = Math.max(320, Math.round(rect.width * dpr));
      const targetH = Math.max(240, Math.round(rect.height * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      return { width: rect.width || 800, height: rect.height || 550, dpr };
    };

    const render3DFrame = () => {
      if (autoRotate && !isDragging && !isPanning) {
        localRotY += 0.0025;
        setRotY(localRotY);
      }

      const { width, height, dpr } = syncCanvasSize();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const centerX = width / 2 + panX;
      const centerY = height / 2 + panY;

      const isLight = document.documentElement.getAttribute('data-theme') === 'light';

      // Theme-Aware Canvas Background (Cream Beige in Light Theme, Dark Slate in Dark Theme)
      ctx.fillStyle = isLight ? '#FFFCDC' : '#0B0F19';
      ctx.fillRect(0, 0, width, height);

      // 3D Rotation Matrix Coefficients
      const cosY = Math.cos(localRotY);
      const sinY = Math.sin(localRotY);
      const cosX = Math.cos(rotX);
      const sinX = Math.sin(rotX);

      // Project Nodes into 2D Screen Space with Z-Depth
      const projectedNodes = graphData.nodes.map((node) => {
        const x1 = node.x * cosY - node.z * sinY;
        const z1 = node.z * cosY + node.x * sinY;
        const y1 = node.y * cosX - z1 * sinX;
        const z2 = z1 * cosX + node.y * sinX;

        const fov = 700;
        const denom = Math.max(180, fov + z2 + 480);
        const perspective = (fov / denom) * zoomLevel;

        const projX = centerX + x1 * perspective;
        const projY = centerY + y1 * perspective;

        return {
          ...node,
          projX,
          projY,
          projScale: Math.max(0.45, Math.min(1.6, perspective)),
          projZ: z2
        };
      });

      // Sort nodes back-to-front (Painter's Z-depth algorithm)
      projectedNodes.sort((a, b) => b.projZ - a.projZ);

      // Render 3D Constellation Mesh Lines (Edges)
      graphData.edges.forEach((edge) => {
        const fromNode = projectedNodes.find((n) => n.id === edge.from);
        const toNode = projectedNodes.find((n) => n.id === edge.to);
        if (!fromNode || !toNode) return;

        const isConnectedToSelected = selectedNode && (selectedNode.id === edge.from || selectedNode.id === edge.to);
        const isConnectedToHovered = hoveredNode && (hoveredNode.id === edge.from || hoveredNode.id === edge.to);

        ctx.beginPath();
        ctx.moveTo(fromNode.projX!, fromNode.projY!);
        ctx.lineTo(toNode.projX!, toNode.projY!);

        if (isConnectedToSelected || isConnectedToHovered) {
          ctx.strokeStyle = isLight ? '#102542' : '#38BDF8';
          ctx.lineWidth = 2.2 * fromNode.projScale!;
          ctx.setLineDash([]);
        } else {
          ctx.strokeStyle = isLight ? 'rgba(16, 37, 66, 0.28)' : 'rgba(148, 163, 184, 0.22)';
          ctx.lineWidth = 1.2 * fromNode.projScale!;
          if (edge.relation === 'mitigates' || edge.relation === 'prevents_decay') {
            ctx.setLineDash([3, 3]);
          } else {
            ctx.setLineDash([]);
          }
        }
        ctx.stroke();

        // Relationship Tag at midpoint on active edges
        if (isConnectedToSelected || isConnectedToHovered) {
          const midX = (fromNode.projX! + toNode.projX!) / 2;
          const midY = (fromNode.projY! + toNode.projY!) / 2;

          ctx.fillStyle = isLight ? 'rgba(255, 252, 220, 0.95)' : 'rgba(15, 23, 42, 0.9)';
          ctx.strokeStyle = isLight ? '#102542' : '#38BDF8';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.roundRect(midX - 32, midY - 9, 64, 18, 5);
          ctx.fill();
          ctx.stroke();

          ctx.fillStyle = isLight ? '#102542' : '#38BDF8';
          ctx.font = 'bold 9px monospace';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(edge.relation, midX, midY);
        }
      });

      // Render 3D Constellation Nodes
      projectedNodes.forEach((node) => {
        const isSelected = selectedNode?.id === node.id;
        const isHovered = hoveredNode?.id === node.id;
        const isCore = node.type === 'core';

        ctx.save();
        ctx.translate(node.projX!, node.projY!);

        if (isCore) {
          // ROOT NODE ALONE: Highlighted Oval Pill Shape with centered text!
          const labelText = node.label.length > 26 ? `${node.label.substring(0, 24)}...` : node.label;
          ctx.font = `bold ${Math.max(11, Math.round(13 * node.projScale!))}px sans-serif`;

          const textMetrics = ctx.measureText(labelText);
          const padX = 16;
          const padY = 8;
          const bgWidth = textMetrics.width + padX * 2;
          const bgHeight = 14 + padY * 2;
          const borderRadius = bgHeight / 2; // Highlighted Oval Pill Shape

          // Outer Glowing Oval Halo
          ctx.beginPath();
          ctx.roundRect(-bgWidth / 2 - 3, -bgHeight / 2 - 3, bgWidth + 6, bgHeight + 6, borderRadius + 3);
          ctx.fillStyle = isLight ? 'rgba(16, 37, 66, 0.15)' : 'rgba(214, 200, 223, 0.2)';
          ctx.fill();

          // Transparent Glass Oval Pill Body
          ctx.beginPath();
          ctx.roundRect(-bgWidth / 2, -bgHeight / 2, bgWidth, bgHeight, borderRadius);
          ctx.fillStyle = isLight ? 'rgba(255, 252, 220, 0.92)' : 'rgba(15, 23, 42, 0.92)';
          ctx.strokeStyle = isLight ? '#102542' : '#D6C8DF';
          ctx.lineWidth = 2.5;
          ctx.fill();
          ctx.stroke();

          // Centered Root Text Label
          ctx.fillStyle = isLight ? '#102542' : '#F8FAFC';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.shadowColor = isLight ? 'rgba(255, 255, 255, 0.8)' : 'rgba(0, 0, 0, 0.7)';
          ctx.shadowBlur = 3;
          ctx.fillText(labelText, 0, 1);
        } else {
          // NON-ROOT NODES: Sleek Constellation Sphere Dots with adjacent text labels!
          const baseDotRadius = isSelected || isHovered ? 7.5 : 5.5;
          const radius = baseDotRadius * node.projScale!;

          // Outer Glow Halo Ring
          ctx.beginPath();
          ctx.arc(0, 0, radius + 5, 0, Math.PI * 2);
          ctx.fillStyle = isSelected || isHovered
            ? (isLight ? 'rgba(16, 37, 66, 0.2)' : 'rgba(56, 189, 248, 0.35)')
            : (isLight ? 'rgba(16, 37, 66, 0.06)' : 'rgba(255, 255, 255, 0.08)');
          ctx.fill();

          // Node Dot Sphere Body
          ctx.beginPath();
          ctx.arc(0, 0, radius, 0, Math.PI * 2);

          if (isSelected || isHovered) {
            ctx.fillStyle = isLight ? '#2563EB' : '#38BDF8';
            ctx.strokeStyle = isLight ? '#1D4ED8' : '#7DD3FC';
            ctx.lineWidth = 2.5;
          } else {
            if (isLight) {
              switch (node.type) {
                case 'branch': ctx.fillStyle = '#2563EB'; break;
                case 'math': ctx.fillStyle = '#7C3AED'; break;
                case 'component': ctx.fillStyle = '#059669'; break;
                case 'application': ctx.fillStyle = '#D97706'; break;
                default: ctx.fillStyle = '#102542';
              }
              ctx.strokeStyle = 'rgba(16, 37, 66, 0.4)';
            } else {
              switch (node.type) {
                case 'branch': ctx.fillStyle = '#38BDF8'; break;
                case 'math': ctx.fillStyle = '#C084FC'; break;
                case 'component': ctx.fillStyle = '#34D399'; break;
                case 'application': ctx.fillStyle = '#FBBF24'; break;
                default: ctx.fillStyle = '#94A3B8';
              }
              ctx.strokeStyle = 'rgba(255, 255, 255, 0.6)';
            }
            ctx.lineWidth = 1;
          }

          ctx.fill();
          ctx.stroke();

          // Adjacent Floating Text Label with subtle readable pill
          const labelText = node.label.length > 32 ? `${node.label.substring(0, 30)}...` : node.label;
          ctx.font = `600 ${Math.max(10, Math.round(11 * node.projScale!))}px sans-serif`;
          const textW = ctx.measureText(labelText).width;
          const labelX = radius + 8;

          ctx.fillStyle = isLight ? 'rgba(255, 252, 220, 0.85)' : 'rgba(11, 15, 25, 0.8)';
          ctx.beginPath();
          ctx.roundRect(labelX - 4, -9, textW + 8, 18, 5);
          ctx.fill();

          ctx.fillStyle = isSelected || isHovered
            ? (isLight ? '#2563EB' : '#38BDF8')
            : (isLight ? '#102542' : '#E2E8F0');

          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(labelText, labelX, 0);
        }

        ctx.restore();
      });

      animId = requestAnimationFrame(render3DFrame);
    };

    render3DFrame();

    return () => {
      cancelAnimationFrame(animId);
    };
  }, [isOpen, modalView, graphData, rotX, rotY, panX, panY, autoRotate, zoomLevel, isDragging, isPanning, selectedNode, hoveredNode]);

  // Handle 3D Drag to Rotate / Pan (X, Y, Z Motion)
  const handleMouseDown = (e: React.MouseEvent) => {
    if (e.button === 2 || e.shiftKey) {
      // Right Click or Shift+Drag = Pan Mode (X & Y translation)
      setIsPanning(true);
    } else {
      // Left Click Drag = Rotate Mode (X & Y rotation)
      setIsDragging(true);
    }
    setDragStart({ x: e.clientX, y: e.clientY });
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (!canvasRef.current || !graphData) return;

    if (isPanning) {
      const deltaX = e.clientX - dragStart.x;
      const deltaY = e.clientY - dragStart.y;
      setPanX((prev) => prev + deltaX);
      setPanY((prev) => prev + deltaY);
      setDragStart({ x: e.clientX, y: e.clientY });
    } else if (isDragging) {
      const deltaX = e.clientX - dragStart.x;
      const deltaY = e.clientY - dragStart.y;
      setRotY((prev) => prev + deltaX * 0.005);
      setRotX((prev) => Math.max(-1.4, Math.min(1.4, prev + deltaY * 0.005)));
      setDragStart({ x: e.clientX, y: e.clientY });
    } else {
      // Pick nearest 3D projected node for hover
      const rect = canvasRef.current.getBoundingClientRect();
      const mouseX = e.clientX - rect.left;
      const mouseY = e.clientY - rect.top;

      const centerX = rect.width / 2 + panX;
      const centerY = rect.height / 2 + panY;
      const cosY = Math.cos(rotY);
      const sinY = Math.sin(rotY);
      const cosX = Math.cos(rotX);
      const sinX = Math.sin(rotX);

      let foundHover: Node3D | null = null;

      graphData.nodes.forEach((node) => {
        const x1 = node.x * cosY - node.z * sinY;
        const z1 = node.z * cosY + node.x * sinY;
        const y1 = node.y * cosX - z1 * sinX;
        const z2 = z1 * cosX + node.y * sinX;

        const fov = 700;
        const denom = Math.max(180, fov + z2 + 480);
        const perspective = (fov / denom) * zoomLevel;

        const projX = centerX + x1 * perspective;
        const projY = centerY + y1 * perspective;

        const dist = Math.hypot(mouseX - projX, mouseY - projY);
        if (dist < Math.max(18, 26 * perspective)) {
          foundHover = node;
        }
      });

      setHoveredNode(foundHover);
    }
  };

  const handleMouseUp = () => {
    setIsDragging(false);
    setIsPanning(false);
  };

  // Click 3D Node
  const handleCanvasClick = () => {
    if (hoveredNode) {
      setSelectedNode(hoveredNode);
    }
  };

  if (!isOpen) return null;

  return createPortal(
    <div className="fixed inset-0 z-[99999] flex items-center justify-center p-4 md:p-6 bg-black/80 backdrop-blur-xl animate-fade-in">
      <div className="w-full max-w-7xl h-[92vh] bg-[var(--card-bg)] border border-[var(--border-subtle)] rounded-2xl shadow-2xl flex flex-col overflow-hidden glass-panel">
        {/* Header Bar */}
        <div className="px-5 py-3 border-b border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-3 bg-[var(--glass-bg)]/60">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] border border-[var(--border-subtle)]">
              <BookOpen className="w-5 h-5" />
            </div>
            <div>
              <h3 className="font-bold text-base text-[var(--text-primary)] flex items-center gap-2">
                Teacher Resource Studio
                <span className="text-[9px] bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] font-mono font-bold px-2 py-0.5 rounded-full border border-[var(--border-subtle)] uppercase">
                  {modalView === 'roadmap'
                    ? 'Lesson Roadmap'
                    : modalView === 'content'
                    ? 'Lecture Builder'
                    : modalView === 'ppt'
                    ? 'PPTX Deck Maker'
                    : modalView === 'images'
                    ? 'Visuals & Refs'
                    : '3D Concept Map'}
                </span>
              </h3>
              <p className="text-[10px] text-[var(--text-secondary)]">
                Generate roadmaps, lecture notes, PowerPoint decks, and classroom visuals — ready to send to your board
              </p>
            </div>
          </div>

          {/* Studio Tab Switcher */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex flex-wrap items-center gap-1 bg-[var(--accent-primary-soft)] p-1 rounded-xl border border-[var(--border-subtle)]">
              <button
                onClick={() => setModalView('roadmap')}
                className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                  modalView === 'roadmap'
                    ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] shadow-md'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Compass className="w-3.5 h-3.5" />
                <span>Roadmap</span>
              </button>

              <button
                onClick={() => {
                  setModalView('content');
                  if (!teachingContent && !isGeneratingContent && topicInput.trim()) {
                    void generateTeachingContentForTopic(topicInput);
                  }
                }}
                className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                  modalView === 'content'
                    ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] shadow-md'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                <FileText className="w-3.5 h-3.5" />
                <span>Teaching Content</span>
              </button>

              <button
                onClick={() => {
                  setModalView('ppt');
                  if (pptSlides.length === 0 && !isGeneratingPpt && topicInput.trim()) {
                    void generatePptForTopic(topicInput);
                  }
                }}
                className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                  modalView === 'ppt'
                    ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] shadow-md'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Presentation className="w-3.5 h-3.5" />
                <span>PPT Maker</span>
              </button>

              <button
                onClick={() => {
                  setModalView('images');
                  if (!fetchedMedia && !isFetchingImages && topicInput.trim()) {
                    void fetchImagesForTopic(topicInput);
                  }
                }}
                className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                  modalView === 'images'
                    ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] shadow-md'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                <ImageIcon className="w-3.5 h-3.5" />
                <span>Images & Refs</span>
              </button>

              <button
                onClick={() => setModalView('graph')}
                className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                  modalView === 'graph'
                    ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] shadow-md'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Network className="w-3.5 h-3.5" />
                <span>3D Map</span>
              </button>
            </div>

            <button
              onClick={onClose}
              className="p-1.5 rounded-xl border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--accent-primary)] transition-all cursor-pointer shadow-sm ml-1"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* Subject Name & Details Inputs Toolbar */}
        <div className="p-3 bg-[var(--glass-bg)]/40 border-b border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2">
          {/* Subject Name Input */}
          <div className="flex-1 min-w-[220px] relative flex items-center">
            <Search className="w-4 h-4 text-[var(--text-secondary)] absolute left-3" />
            <input
              type="text"
              value={topicInput}
              onChange={(e) => setTopicInput(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handlePrimaryGenerate()}
              placeholder="Enter subject / topic name (e.g. Data Structures, Organic Chemistry)..."
              className="w-full bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl pl-9 pr-3 py-1.5 text-xs text-[var(--text-primary)] placeholder-[var(--text-secondary)] focus:outline-none focus:border-[var(--accent-primary)]"
            />
          </div>

          {/* Details / Syllabus Area */}
          <div className="flex-1 min-w-[240px]">
            <input
              type="text"
              value={detailsInput}
              onChange={(e) => setDetailsInput(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handlePrimaryGenerate()}
              placeholder="Details: grade level, syllabus units, or teaching focus (optional)..."
              className="w-full bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl px-3 py-1.5 text-xs text-[var(--text-primary)] placeholder-[var(--text-secondary)] focus:outline-none focus:border-[var(--accent-primary)]"
            />
          </div>

          {/* Action Controls */}
          <div className="flex items-center gap-2">
            {sentFeedback && (
              <span className="px-2.5 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/30 text-emerald-400 text-[11px] font-bold">
                {sentFeedback}
              </span>
            )}
            <button
              onClick={handlePrimaryGenerate}
              disabled={
                !topicInput.trim() ||
                isGenerating ||
                isGeneratingContent ||
                isGeneratingPpt ||
                isFetchingImages
              }
              className="flex items-center gap-1.5 px-3.5 py-1.5 bg-[var(--accent-primary)] text-[var(--text-inverse)] rounded-xl text-xs font-bold shadow hover:opacity-90 transition-all disabled:opacity-50 cursor-pointer"
            >
              {isGenerating || isGeneratingContent || isGeneratingPpt || isFetchingImages ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  <span>Generating...</span>
                </>
              ) : (
                <>
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>
                    {modalView === 'content'
                      ? 'Create Teaching Content'
                      : modalView === 'ppt'
                      ? 'Generate PPT Outline'
                      : modalView === 'images'
                      ? 'Fetch Images & Refs'
                      : 'Generate Roadmap'}
                  </span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* Modal Main Body */}
        {modalView === 'content' ? (
          <div className="flex-1 overflow-y-auto p-5 md:p-6 bg-[var(--bg-app)] space-y-5">
            {isGeneratingContent && !teachingContent ? (
              <div className="h-full flex flex-col items-center justify-center gap-3 py-16 text-[var(--text-secondary)]">
                <RefreshCw className="w-7 h-7 animate-spin text-[var(--accent-primary)]" />
                <p className="text-xs font-semibold">Generating structured lecture notes & classroom examples...</p>
              </div>
            ) : teachingContent ? (
              <div className="max-w-5xl mx-auto space-y-5">
                <div className="p-4 rounded-2xl bg-[var(--card-bg)] border border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h4 className="text-base font-extrabold text-[var(--text-primary)]">{teachingContent.title}</h4>
                    <p className="text-xs text-[var(--text-secondary)] mt-1 leading-relaxed">{teachingContent.overview}</p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => {
                        const md = [
                          `# ${teachingContent.title}`,
                          teachingContent.overview,
                          '## Learning Objectives',
                          ...teachingContent.learning_objectives.map((o) => `- ${o}`),
                          '## Key Concepts',
                          ...teachingContent.key_concepts.map((c) => `- **${c.term}**: ${c.explanation}`),
                          '## Board Summary',
                          ...teachingContent.board_summary.map((b) => `- ${b}`),
                        ].join('\n');
                        navigator.clipboard.writeText(md);
                        setCopiedContent(true);
                        setTimeout(() => setCopiedContent(false), 2000);
                      }}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--glass-bg)] text-xs font-bold text-[var(--text-primary)] hover:border-[var(--accent-primary)] cursor-pointer"
                    >
                      {copiedContent ? <Check size={13} className="text-emerald-400" /> : <Copy size={13} />}
                      <span>{copiedContent ? 'Copied!' : 'Copy Notes'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        sendSummaryToWhiteboard(
                          teachingContent.title,
                          teachingContent.overview,
                          teachingContent.board_summary || []
                        )
                      }
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[var(--accent-primary)] text-[var(--text-inverse)] text-xs font-bold shadow cursor-pointer hover:opacity-90"
                    >
                      <Send size={13} />
                      <span>Send to Whiteboard</span>
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="p-4 rounded-2xl bg-[var(--card-bg)] border border-[var(--border-subtle)] space-y-2.5">
                    <h5 className="text-xs font-extrabold uppercase tracking-wider text-[var(--accent-primary)]">
                      Learning Objectives
                    </h5>
                    <ul className="space-y-1.5 text-xs text-[var(--text-primary)]">
                      {(teachingContent.learning_objectives || []).map((obj, idx) => (
                        <li key={idx} className="flex items-start gap-2">
                          <CheckCircle2 size={14} className="text-emerald-400 shrink-0 mt-0.5" />
                          <span>{obj}</span>
                        </li>
                      ))}
                    </ul>
                  </div>

                  <div className="p-4 rounded-2xl bg-[var(--card-bg)] border border-[var(--border-subtle)] space-y-2.5">
                    <h5 className="text-xs font-extrabold uppercase tracking-wider text-[var(--accent-primary)]">
                      Whiteboard Summary Points
                    </h5>
                    <ul className="space-y-1.5 text-xs text-[var(--text-primary)]">
                      {(teachingContent.board_summary || []).map((pt, idx) => (
                        <li key={idx} className="flex items-start gap-2">
                          <span className="font-mono font-bold text-[var(--accent-primary)]">{idx + 1}.</span>
                          <span>{pt}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>

                <div className="p-4 rounded-2xl bg-[var(--card-bg)] border border-[var(--border-subtle)] space-y-3">
                  <h5 className="text-xs font-extrabold uppercase tracking-wider text-[var(--accent-primary)]">
                    Key Concepts to Teach
                  </h5>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    {(teachingContent.key_concepts || []).map((kc, idx) => (
                      <div key={idx} className="p-3 rounded-xl bg-[var(--input-bg)] border border-[var(--border-subtle)] space-y-1">
                        <div className="text-xs font-extrabold text-[var(--text-primary)]">{kc.term}</div>
                        <p className="text-[11px] text-[var(--text-secondary)] leading-relaxed">{kc.explanation}</p>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="p-4 rounded-2xl bg-[var(--card-bg)] border border-[var(--border-subtle)] space-y-2.5">
                    <h5 className="text-xs font-extrabold uppercase tracking-wider text-[var(--accent-primary)]">
                      Worked Classroom Example
                    </h5>
                    <p className="text-xs font-bold text-[var(--text-primary)]">
                      {teachingContent.worked_example?.problem}
                    </p>
                    <ol className="space-y-1.5 text-xs text-[var(--text-secondary)] list-decimal list-inside">
                      {(teachingContent.worked_example?.solution_steps || []).map((st, idx) => (
                        <li key={idx}>{st}</li>
                      ))}
                    </ol>
                  </div>

                  <div className="p-4 rounded-2xl bg-[var(--card-bg)] border border-[var(--border-subtle)] space-y-2.5">
                    <h5 className="text-xs font-extrabold uppercase tracking-wider text-[var(--accent-primary)]">
                      Quick Classroom Quiz
                    </h5>
                    <div className="space-y-2">
                      {(teachingContent.quiz_questions || []).map((q, idx) => (
                        <div key={idx} className="p-2.5 rounded-xl bg-[var(--input-bg)] border border-[var(--border-subtle)] space-y-1">
                          <div className="text-xs font-bold text-[var(--text-primary)]">Q{idx + 1}. {q.question}</div>
                          <div className="text-[11px] text-emerald-400">Ans: {q.answer}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              <div className="h-full flex flex-col items-center justify-center gap-3 py-16 text-[var(--text-secondary)]">
                <FileText className="w-8 h-8 text-[var(--accent-primary)]" />
                <p className="text-xs">Click <strong>Create Teaching Content</strong> above to build lecture notes for this topic.</p>
              </div>
            )}
          </div>
        ) : modalView === 'ppt' ? (
          <div className="flex-1 overflow-y-auto p-5 md:p-6 bg-[var(--bg-app)] space-y-4">
            <div className="max-w-5xl mx-auto space-y-4">
              {/* Deck Header & Download Bar */}
              <div className="p-4 rounded-2xl bg-[var(--card-bg)] border border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-3 flex-1 min-w-[260px]">
                  <input
                    type="text"
                    value={pptTitle || topicInput}
                    onChange={(e) => setPptTitle(e.target.value)}
                    placeholder="Presentation Title"
                    className="px-3 py-1.5 rounded-xl bg-[var(--input-bg)] border border-[var(--border-subtle)] text-xs font-bold text-[var(--text-primary)] min-w-[220px]"
                  />
                  <select
                    value={pptSlideCount}
                    onChange={(e) => setPptSlideCount(Number(e.target.value))}
                    className="px-2.5 py-1.5 rounded-xl bg-[var(--input-bg)] border border-[var(--border-subtle)] text-xs font-semibold text-[var(--text-primary)] cursor-pointer"
                  >
                    <option value={4}>4 Slides</option>
                    <option value={6}>6 Slides</option>
                    <option value={8}>8 Slides</option>
                    <option value={10}>10 Slides</option>
                  </select>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      setPptSlides((prev) => [
                        ...prev,
                        { title: `Slide ${prev.length + 1}`, bullets: ['Key point 1', 'Key point 2'], speaker_notes: '' },
                      ])
                    }
                    className="flex items-center gap-1 px-3 py-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--glass-bg)] text-xs font-bold text-[var(--text-primary)] hover:border-[var(--accent-primary)] cursor-pointer"
                  >
                    <Plus size={13} />
                    <span>Add Slide</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleDownloadPptx}
                    disabled={isDownloadingPpt || pptSlides.length === 0}
                    className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-emerald-500 text-white text-xs font-bold shadow hover:bg-emerald-600 disabled:opacity-50 cursor-pointer"
                  >
                    <Download size={14} />
                    <span>{isDownloadingPpt ? 'Building .pptx...' : 'Download .pptx'}</span>
                  </button>
                </div>
              </div>

              {isGeneratingPpt && pptSlides.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-3 py-16 text-[var(--text-secondary)]">
                  <RefreshCw className="w-7 h-7 animate-spin text-[var(--accent-primary)]" />
                  <p className="text-xs font-semibold">Drafting editable PowerPoint slides...</p>
                </div>
              ) : pptSlides.length > 0 ? (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {pptSlides.map((slide, sIdx) => (
                    <div
                      key={sIdx}
                      className="p-4 rounded-2xl bg-[var(--card-bg)] border border-[var(--border-subtle)] space-y-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded bg-[var(--accent-primary-soft)] text-[var(--accent-primary)]">
                          Slide {sIdx + 1}
                        </span>
                        <button
                          type="button"
                          onClick={() => setPptSlides((prev) => prev.filter((_, idx) => idx !== sIdx))}
                          className="p-1 rounded-lg text-[var(--text-secondary)] hover:text-rose-400 cursor-pointer"
                          title="Remove slide"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>

                      <input
                        type="text"
                        value={slide.title}
                        onChange={(e) => {
                          const val = e.target.value;
                          setPptSlides((prev) => prev.map((s, idx) => (idx === sIdx ? { ...s, title: val } : s)));
                        }}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[var(--input-bg)] border border-[var(--border-subtle)] text-xs font-bold text-[var(--text-primary)]"
                      />

                      <textarea
                        rows={4}
                        value={(slide.bullets || []).join('\n')}
                        onChange={(e) => {
                          const lines = e.target.value.split('\n');
                          setPptSlides((prev) => prev.map((s, idx) => (idx === sIdx ? { ...s, bullets: lines } : s)));
                        }}
                        placeholder="One bullet point per line..."
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[var(--input-bg)] border border-[var(--border-subtle)] text-[11px] text-[var(--text-primary)] resize-y"
                      />

                      {slide.speaker_notes !== undefined && (
                        <p className="text-[10px] text-[var(--text-secondary)] italic">
                          Speaker note: {slide.speaker_notes}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="flex flex-col items-center justify-center gap-3 py-16 text-[var(--text-secondary)]">
                  <Presentation className="w-8 h-8 text-[var(--accent-primary)]" />
                  <p className="text-xs">Click <strong>Generate PPT Outline</strong> above to create editable lecture slides and download `.pptx`.</p>
                </div>
              )}
            </div>
          </div>
        ) : modalView === 'images' ? (
          <div className="flex-1 overflow-y-auto p-5 md:p-6 bg-[var(--bg-app)] space-y-5">
            {isFetchingImages && !fetchedMedia ? (
              <div className="flex flex-col items-center justify-center gap-3 py-16 text-[var(--text-secondary)]">
                <RefreshCw className="w-7 h-7 animate-spin text-[var(--accent-primary)]" />
                <p className="text-xs font-semibold">Fetching topic diagrams, images & teaching references...</p>
              </div>
            ) : fetchedMedia ? (
              <div className="max-w-5xl mx-auto space-y-5">
                <div className="space-y-3">
                  <h4 className="text-xs font-extrabold uppercase tracking-wider text-[var(--accent-primary)]">
                    Fetched Topic Images ({fetchedMedia.images?.length || 0})
                  </h4>
                  {fetchedMedia.images?.length > 0 ? (
                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
                      {fetchedMedia.images.map((img, idx) => (
                        <div
                          key={idx}
                          className="rounded-2xl bg-[var(--card-bg)] border border-[var(--border-subtle)] overflow-hidden flex flex-col justify-between"
                        >
                          <div className="h-40 bg-black/30 flex items-center justify-center overflow-hidden">
                            <img
                              src={img.url}
                              alt={img.description}
                              className="w-full h-full object-contain"
                              loading="lazy"
                            />
                          </div>
                          <div className="p-3 space-y-2">
                            <p className="text-[11px] text-[var(--text-primary)] line-clamp-2">{img.description}</p>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => sendImageToWhiteboard(img.url, img.description)}
                                className="flex-1 flex items-center justify-center gap-1 py-1.5 px-2 rounded-lg bg-[var(--accent-primary)] text-[var(--text-inverse)] text-[11px] font-bold cursor-pointer hover:opacity-90"
                              >
                                <Send size={11} />
                                <span>Insert to Board</span>
                              </button>
                              <a
                                href={img.url}
                                target="_blank"
                                rel="noreferrer"
                                className="p-1.5 rounded-lg border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                                title="Open image URL"
                              >
                                <ExternalLink size={12} />
                              </a>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-[var(--text-secondary)]">No direct image thumbnails returned for this query. Try a more specific diagram keyword (e.g. `"CNN architecture diagram"`).</p>
                  )}
                </div>

                <div className="space-y-3">
                  <h4 className="text-xs font-extrabold uppercase tracking-wider text-[var(--accent-primary)]">
                    Web Teaching References ({fetchedMedia.resources?.length || 0})
                  </h4>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {(fetchedMedia.resources || []).map((ref, idx) => (
                      <a
                        key={idx}
                        href={ref.url}
                        target="_blank"
                        rel="noreferrer"
                        className="p-3.5 rounded-xl bg-[var(--card-bg)] border border-[var(--border-subtle)] hover:border-[var(--accent-primary)] transition-all space-y-1 block"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-bold text-[var(--text-primary)] truncate">{ref.title}</span>
                          <ExternalLink size={12} className="text-[var(--accent-primary)] shrink-0" />
                        </div>
                        <p className="text-[11px] text-[var(--text-secondary)] line-clamp-2">{ref.snippet}</p>
                      </a>
                    ))}
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center gap-3 py-16 text-[var(--text-secondary)]">
                <ImageIcon className="w-8 h-8 text-[var(--accent-primary)]" />
                <p className="text-xs">Click <strong>Fetch Images & Refs</strong> above to find diagrams and references for your board.</p>
              </div>
            )}
          </div>
        ) : modalView === 'roadmap' ? (
          /* PRODUCTION INTERACTIVE ROADMAP TREE & MODULE STUDIO */
          <div className="flex-1 flex flex-col md:flex-row overflow-hidden relative">
            {/* Left/Center: Interactive Branch Tree & Progress Bar */}
            <div className="flex-1 bg-[var(--bg-app)] p-5 md:p-6 overflow-y-auto space-y-5">
              {isGenerating && !graphData?.roadmap ? (
                <div className="h-full flex flex-col items-center justify-center gap-3 py-16 text-[var(--text-secondary)]">
                  <RefreshCw className="w-7 h-7 animate-spin text-[var(--accent-primary)]" />
                  <p className="text-xs font-semibold">Generating lesson roadmap & milestones...</p>
                </div>
              ) : !graphData?.roadmap?.phases?.length ? (
                <div className="h-full flex flex-col items-center justify-center text-center max-w-lg mx-auto gap-4 py-14">
                  <div className="w-12 h-12 rounded-2xl bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] flex items-center justify-center border border-[var(--border-subtle)]">
                    <Compass className="w-6 h-6" />
                  </div>
                  <div className="space-y-1.5">
                    <h4 className="text-sm font-extrabold text-[var(--text-primary)]">
                      Create a Lesson Roadmap & Teaching Resources
                    </h4>
                    <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
                      Enter your <strong>Subject / Topic Name</strong> and any <strong>Details</strong> (grade level, syllabus topics, or duration) above, then click <strong>Generate Roadmap</strong> — or switch tabs to build <strong>Teaching Content</strong>, a downloadable <strong>.pptx</strong> deck, or fetch <strong>Images & Refs</strong>.
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={!topicInput.trim() || isGenerating}
                    onClick={() => generateGraphForTopic(topicInput, detailsInput)}
                    className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[var(--accent-primary)] text-[var(--text-inverse)] text-xs font-bold shadow cursor-pointer disabled:opacity-40"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>{topicInput.trim() ? `Generate Roadmap for "${topicInput.trim()}"` : 'Enter a Subject Name Above First'}</span>
                  </button>
                </div>
              ) : (
              <>
              {/* Overall Completion Percentage Header Bar */}
              <div className="p-4 rounded-2xl bg-[var(--card-bg)] border border-[var(--border-subtle)] shadow-sm space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <Trophy className="w-5 h-5 text-[var(--accent-primary)] animate-bounce" />
                    <div>
                      <h4 className="font-extrabold text-sm text-[var(--text-primary)]">
                        Mastery Completion: <span className="text-[var(--accent-primary)] font-mono">{completionPercentage}%</span>
                      </h4>
                      <p className="text-[10px] text-[var(--text-secondary)]">
                        {completedCount} of {totalRoadmapNodes} modules mastered in {graphData?.topic || topicInput}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      onClick={handleMarkAllCompleted}
                      className="px-2.5 py-1 rounded-lg text-[10px] font-bold border border-[var(--border-subtle)] bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] hover:border-[var(--accent-primary)] transition-all cursor-pointer flex items-center gap-1"
                    >
                      <CheckSquare size={12} />
                      <span>Mark All</span>
                    </button>
                    <button
                      onClick={handleResetProgress}
                      className="px-2.5 py-1 rounded-lg text-[10px] font-bold border border-[var(--border-subtle)] bg-[var(--glass-bg)] text-[var(--text-secondary)] hover:text-rose-500 hover:border-rose-500 transition-all cursor-pointer flex items-center gap-1"
                    >
                      <RotateCcw size={12} />
                      <span>Reset</span>
                    </button>
                  </div>
                </div>

                {/* Smooth Animated Progress Bar */}
                <div className="w-full bg-[var(--input-bg)] border border-[var(--border-subtle)] h-3 rounded-full overflow-hidden p-0.5 shadow-inner">
                  <div
                    className="bg-gradient-to-r from-indigo-500 via-purple-500 to-emerald-400 h-full rounded-full transition-all duration-500 shadow-sm"
                    style={{ width: `${completionPercentage}%` }}
                  />
                </div>
              </div>

              {/* Roadmap.sh Legend Bar */}
              <div className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-xl bg-[var(--glass-bg)]/60 border border-[var(--border-subtle)] text-[10px]">
                <div className="flex flex-wrap items-center gap-3 font-semibold">
                  <span className="flex items-center gap-1 text-purple-400 font-bold">
                    <span className="w-2.5 h-2.5 rounded-full bg-purple-500 inline-block" /> Personal Recommendation
                  </span>
                  <span className="flex items-center gap-1 text-emerald-400 font-bold">
                    <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 inline-block" /> Alternative Option
                  </span>
                  <span className="flex items-center gap-1 text-slate-400 font-bold">
                    <span className="w-2.5 h-2.5 rounded-full bg-slate-400 inline-block" /> Optional / Advanced
                  </span>
                </div>
                <span className="text-[9px] font-mono text-[var(--text-secondary)]">Click checkbox to track your progress</span>
              </div>

              {/* Interactive Roadmap Tree Nodes (roadmap.sh style vertical spine & branches) */}
              <div className="relative max-w-3xl mx-auto space-y-8 py-2">
                {(graphData?.roadmap?.phases || []).map((phase: RoadmapPhase) => {
                  const isPhaseCompleted = completedNodeIds.has(phase.id);
                  return (
                    <div key={phase.id} className="space-y-4 relative">
                      {/* Central Spine Main Phase Header Box */}
                      <div
                        onClick={() => setSelectedRoadmapItem({
                          id: phase.id,
                          title: phase.title,
                          type: 'recommended',
                          summary: phase.summary,
                          phaseTitle: `Phase ${phase.phase_number}`,
                          project: phase.milestone_project
                        })}
                        className={`p-4 rounded-2xl border-2 transition-all cursor-pointer shadow-lg flex items-center justify-between gap-4 ${
                          isPhaseCompleted
                            ? 'bg-emerald-500/10 border-emerald-500 text-emerald-300'
                            : 'bg-[#FFEB3B]/10 border-[#FBC02D] text-[var(--text-primary)] hover:border-[var(--accent-primary)]'
                        }`}
                      >
                        <div className="flex items-center gap-3">
                          {/* Interactive Checkbox */}
                          <button
                            onClick={(e) => toggleNodeCompletion(phase.id, e)}
                            className="p-1 rounded-lg hover:scale-110 transition-transform cursor-pointer"
                            title={isPhaseCompleted ? "Mark incomplete" : "Mark completed"}
                          >
                            {isPhaseCompleted ? (
                              <CheckCircle2 className="w-6 h-6 text-emerald-400 fill-emerald-500/20" />
                            ) : (
                              <Circle className="w-6 h-6 text-[#FBC02D] hover:text-emerald-400 transition-colors" />
                            )}
                          </button>
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="px-2 py-0.5 rounded-full text-[9px] font-extrabold font-mono uppercase bg-[#FBC02D] text-black">
                                Phase {phase.phase_number}
                              </span>
                              <span className="text-xs font-bold font-mono text-[var(--accent-primary)] bg-[var(--accent-primary-soft)] px-2 py-0.5 rounded-md border border-[var(--border-subtle)]">
                                ⏱️ {phase.duration}
                              </span>
                            </div>
                            <h3 className={`font-bold text-sm mt-1 ${isPhaseCompleted ? 'line-through opacity-80' : ''}`}>
                              {phase.title}
                            </h3>
                          </div>
                        </div>

                        <span className="text-[10px] font-bold text-[var(--text-secondary)] bg-[var(--card-bg)] px-2.5 py-1 rounded-lg border border-[var(--border-subtle)] whitespace-nowrap">
                          {phase.status}
                        </span>
                      </div>

                      {/* Sections under phase */}
                      {phase.sections && phase.sections.length > 0 && (
                        <div className="pl-6 space-y-4 border-l-2 border-dashed border-[#FBC02D]/40 ml-6">
                          {phase.sections.map((sec: RoadmapSection) => {
                            const isSecCompleted = completedNodeIds.has(sec.id);
                            return (
                              <div key={sec.id} className="space-y-2">
                                {/* Spine Section Node Box */}
                                <div
                                  onClick={() => setSelectedRoadmapItem({
                                    id: sec.id,
                                    title: sec.title,
                                    type: sec.type || 'recommended',
                                    summary: sec.summary || `Section topic in Phase ${phase.phase_number}`,
                                    phaseTitle: `Phase ${phase.phase_number}: ${phase.title}`
                                  })}
                                  className={`p-3 rounded-xl border transition-all cursor-pointer flex items-center justify-between gap-3 ${
                                    isSecCompleted
                                      ? 'bg-emerald-500/10 border-emerald-500 text-emerald-300'
                                      : sec.type === 'alternative'
                                      ? 'bg-emerald-500/5 border-emerald-500/40 text-[var(--text-primary)] hover:border-emerald-500'
                                      : 'bg-[var(--card-bg)] border-[var(--border-subtle)] text-[var(--text-primary)] hover:border-[var(--accent-primary)]'
                                  }`}
                                >
                                  <div className="flex items-center gap-2.5">
                                    <button
                                      onClick={(e) => toggleNodeCompletion(sec.id, e)}
                                      className="hover:scale-110 transition-transform cursor-pointer"
                                    >
                                      {isSecCompleted ? (
                                        <CheckCircle2 className="w-5 h-5 text-emerald-400" />
                                      ) : (
                                        <Circle className="w-5 h-5 text-[var(--text-secondary)] hover:text-emerald-400 transition-colors" />
                                      )}
                                    </button>
                                    <h4 className={`text-xs font-bold ${isSecCompleted ? 'line-through opacity-70' : ''}`}>
                                      {sec.title}
                                    </h4>
                                  </div>
                                  <span className="text-[9px] font-mono font-bold px-2 py-0.5 rounded-full border border-[var(--border-subtle)] uppercase bg-[var(--accent-primary-soft)] text-[var(--accent-primary)]">
                                    {sec.type || 'Recommended'}
                                  </span>
                                </div>

                                {/* Sub-items branching right */}
                                {sec.sub_items && sec.sub_items.length > 0 && (
                                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2 pl-4">
                                    {sec.sub_items.map((sub: RoadmapSubItem) => {
                                      const isSubCompleted = completedNodeIds.has(sub.id);
                                      return (
                                        <div
                                          key={sub.id}
                                          onClick={() => setSelectedRoadmapItem({
                                            id: sub.id,
                                            title: sub.title,
                                            type: sub.type || 'recommended',
                                            summary: sub.summary || `Detailed sub-topic under ${sec.title}`,
                                            phaseTitle: `Section: ${sec.title}`
                                          })}
                                          className={`p-2.5 rounded-xl border transition-all cursor-pointer flex items-center justify-between gap-2 text-xs ${
                                            isSubCompleted
                                              ? 'bg-emerald-500/10 border-emerald-500/60 text-emerald-300'
                                              : 'bg-[var(--glass-bg)] border-[var(--border-subtle)] text-[var(--text-primary)] hover:border-[var(--accent-primary)]'
                                          }`}
                                        >
                                          <div className="flex items-center gap-2 truncate">
                                            <button
                                              onClick={(e) => toggleNodeCompletion(sub.id, e)}
                                              className="hover:scale-110 transition-transform cursor-pointer shrink-0"
                                            >
                                              {isSubCompleted ? (
                                                <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                                              ) : (
                                                <Circle className="w-4 h-4 text-[var(--text-secondary)] hover:text-emerald-400 transition-colors" />
                                              )}
                                            </button>
                                            <span className={`truncate font-medium ${isSubCompleted ? 'line-through opacity-70' : ''}`}>
                                              {sub.title}
                                            </span>
                                          </div>
                                        </div>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
              </>
              )}
            </div>

            {/* Right Panel: Working Roadmap Module Actions (shown once roadmap is generated) */}
            {graphData?.roadmap?.phases?.length ? (
            <div className="w-full md:w-80 border-t md:border-t-0 md:border-l border-[var(--border-subtle)] bg-[var(--glass-bg)]/40 p-4 space-y-4 overflow-y-auto">
              {selectedRoadmapItem ? (
                <div className="space-y-3.5 animate-fade-in text-[var(--text-primary)]">
                  <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2">
                    <div className="flex items-center gap-2 text-[var(--accent-primary)]">
                      <Compass className="w-4 h-4" />
                      <h4 className="text-xs font-bold uppercase tracking-wider text-[var(--text-primary)]">
                        Module Actions
                      </h4>
                    </div>
                    <button
                      onClick={(e) => toggleNodeCompletion(selectedRoadmapItem.id, e)}
                      className={`px-2.5 py-1 rounded-lg text-[10px] font-bold border transition-all cursor-pointer flex items-center gap-1 ${
                        completedNodeIds.has(selectedRoadmapItem.id)
                          ? 'bg-emerald-500/20 border-emerald-500 text-emerald-400'
                          : 'bg-[var(--accent-primary-soft)] border-[var(--border-subtle)] text-[var(--accent-primary)]'
                      }`}
                    >
                      <CheckCircle2 size={12} />
                      <span>{completedNodeIds.has(selectedRoadmapItem.id) ? 'Done' : 'Mark Done'}</span>
                    </button>
                  </div>

                  <div>
                    <span className="text-[9px] font-mono text-[var(--text-secondary)] block mb-1">
                      {selectedRoadmapItem.phaseTitle || 'Roadmap Module'}
                    </span>
                    <h3 className="text-sm font-bold text-[var(--text-primary)] leading-snug">
                      {selectedRoadmapItem.title}
                    </h3>
                  </div>

                  <div className="p-3.5 rounded-xl bg-[var(--card-bg)] border border-[var(--border-subtle)] text-xs text-[var(--text-primary)] leading-relaxed space-y-1.5">
                    <span className="text-[9px] font-bold text-[var(--text-secondary)] uppercase tracking-wider block">
                      Module Breakdown
                    </span>
                    <p>{selectedRoadmapItem.summary}</p>
                  </div>

                  {selectedRoadmapItem.project && (
                    <div className="p-3.5 rounded-xl bg-[var(--accent-primary-soft)] border border-[var(--border-subtle)] text-xs space-y-1.5">
                      <span className="text-[10px] font-extrabold uppercase text-[var(--accent-primary)] tracking-wider flex items-center gap-1">
                        🎯 Class Activity / Milestone
                      </span>
                      <p className="font-bold text-[var(--text-primary)] leading-snug">{selectedRoadmapItem.project}</p>
                    </div>
                  )}

                  <div className="space-y-2 pt-1">
                    <button
                      type="button"
                      onClick={() => {
                        const moduleTopic = `${graphData.topic || topicInput}: ${selectedRoadmapItem.title}`;
                        setModalView('content');
                        void generateTeachingContentForTopic(moduleTopic, selectedRoadmapItem.summary);
                      }}
                      className="w-full py-2 px-3 rounded-xl bg-[var(--accent-primary)] text-[var(--text-inverse)] text-xs font-bold flex items-center justify-center gap-2 shadow hover:opacity-90 transition-all cursor-pointer"
                    >
                      <FileText size={14} />
                      <span>Create Teaching Content</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const moduleTopic = `${graphData.topic || topicInput}: ${selectedRoadmapItem.title}`;
                        setModalView('ppt');
                        void generatePptForTopic(moduleTopic, selectedRoadmapItem.summary);
                      }}
                      className="w-full py-2 px-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--card-bg)] text-[var(--text-primary)] hover:border-[var(--accent-primary)] text-xs font-bold flex items-center justify-center gap-2 transition-all cursor-pointer"
                    >
                      <Presentation size={14} className="text-[var(--accent-primary)]" />
                      <span>Make PPT Slides</span>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        sendSummaryToWhiteboard(
                          selectedRoadmapItem.title,
                          selectedRoadmapItem.summary,
                          [
                            selectedRoadmapItem.phaseTitle || 'Module',
                            ...(selectedRoadmapItem.project ? [`Activity: ${selectedRoadmapItem.project}`] : []),
                          ]
                        )
                      }
                      className="w-full py-2 px-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--glass-bg)] text-[var(--text-primary)] hover:border-[var(--accent-primary)] text-xs font-bold flex items-center justify-center gap-2 transition-all cursor-pointer"
                    >
                      <Send size={13} className="text-[var(--accent-primary)]" />
                      <span>Send Module to Board</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="space-y-3.5 text-[var(--text-primary)]">
                  <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] pb-2 text-[var(--accent-primary)]">
                    <Sparkles className="w-4 h-4" />
                    <h4 className="text-xs font-bold uppercase tracking-wider text-[var(--text-primary)]">
                      Course Studio Actions
                    </h4>
                  </div>
                  <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
                    Click any phase or sub-topic on the left to build module-specific notes, or use the quick actions below for <strong>{graphData.topic}</strong>:
                  </p>
                  <div className="space-y-2">
                    <button
                      type="button"
                      onClick={() => {
                        setModalView('content');
                        void generateTeachingContentForTopic(graphData.topic || topicInput, detailsInput);
                      }}
                      className="w-full py-2 px-3 rounded-xl bg-[var(--accent-primary)] text-[var(--text-inverse)] text-xs font-bold flex items-center justify-center gap-2 shadow cursor-pointer"
                    >
                      <FileText size={14} />
                      <span>Generate Lecture Notes</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setModalView('ppt');
                        void generatePptForTopic(graphData.topic || topicInput, detailsInput);
                      }}
                      className="w-full py-2 px-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--card-bg)] text-[var(--text-primary)] hover:border-[var(--accent-primary)] text-xs font-bold flex items-center justify-center gap-2 cursor-pointer"
                    >
                      <Presentation size={14} className="text-[var(--accent-primary)]" />
                      <span>Generate PPT Deck</span>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        sendSummaryToWhiteboard(
                          `Roadmap: ${graphData.topic}`,
                          `Estimated duration: ${graphData.roadmap?.total_duration || '4-6 Weeks'}`,
                          (graphData.roadmap?.phases || []).map((p) => `${p.title} (${p.duration})`)
                        )
                      }
                      className="w-full py-2 px-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--glass-bg)] text-[var(--text-primary)] hover:border-[var(--accent-primary)] text-xs font-bold flex items-center justify-center gap-2 cursor-pointer"
                    >
                      <Send size={13} className="text-[var(--accent-primary)]" />
                      <span>Send Roadmap to Board</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
            ) : null}
          </div>
        ) : (
          /* 3D GRAPHICAL CANVAS UNIVERSE VIEW */
          !graphData ? (
            <div className="flex-1 bg-[var(--bg-app)] flex flex-col items-center justify-center text-center p-6 gap-3">
              <Network className="w-8 h-8 text-[var(--accent-primary)]" />
              <p className="text-xs text-[var(--text-secondary)] max-w-md">
                Enter a <strong>Subject / Topic Name</strong> and optional <strong>Details</strong> above, then click <strong>Generate Roadmap</strong> to build your interactive 3D concept map.
              </p>
            </div>
          ) : (
          <div className="flex-1 flex flex-col md:flex-row overflow-hidden relative">
            {/* Left/Center: Interactive 3D Canvas Universe */}
            <div className="flex-1 bg-[#0B0F19] relative flex items-center justify-center overflow-hidden">
              <canvas
                ref={canvasRef}
                width={800}
                height={550}
                onMouseDown={handleMouseDown}
                onMouseMove={handleMouseMove}
                onMouseUp={handleMouseUp}
                onContextMenu={(e) => e.preventDefault()}
                onClick={handleCanvasClick}
                onWheel={(e) => {
                  e.preventDefault();
                  const delta = e.deltaY < 0 ? 0.08 : -0.08;
                  setZoomLevel((z) => Math.max(0.2, Math.min(3.5, z + delta)));
                }}
                className="w-full h-full cursor-grab active:cursor-grabbing select-none"
              />

              {/* Top-Right 3D Interactive Controls Overlay */}
              <div className="absolute top-3 right-3 flex items-center gap-1.5 bg-[var(--card-bg)]/80 backdrop-blur-md border border-[var(--border-subtle)] p-1.5 rounded-xl shadow-lg z-10">
                <button
                  onClick={() => setZoomLevel((z) => Math.min(3.5, z + 0.15))}
                  className="p-1.5 rounded-lg hover:bg-[var(--glass-bg)] text-[var(--text-primary)] transition-colors cursor-pointer"
                  title="Zoom In (Z-Axis)"
                >
                  <ZoomIn size={15} />
                </button>
                <button
                  onClick={() => setZoomLevel((z) => Math.max(0.2, z - 0.15))}
                  className="p-1.5 rounded-lg hover:bg-[var(--glass-bg)] text-[var(--text-primary)] transition-colors cursor-pointer"
                  title="Zoom Out (Z-Axis)"
                >
                  <ZoomOut size={15} />
                </button>
                <div className="w-[1px] h-4 bg-[var(--border-subtle)] mx-0.5" />
                <button
                  onClick={handleReset3DView}
                  className="p-1.5 rounded-lg hover:bg-[var(--glass-bg)] text-[var(--text-primary)] transition-colors cursor-pointer"
                  title="Reset 3D X/Y/Z View"
                >
                  <RotateCcw size={15} />
                </button>
                <button
                  onClick={() => setAutoRotate(!autoRotate)}
                  className={`p-1.5 rounded-lg transition-colors cursor-pointer ${
                    autoRotate ? 'bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] font-bold' : 'hover:bg-[var(--glass-bg)] text-[var(--text-secondary)]'
                  }`}
                  title="Toggle 3D Orbit Auto-Rotate"
                >
                  {autoRotate ? <Pause size={15} /> : <Play size={15} />}
                </button>
              </div>

              {/* Bottom-Left Motion Helper Badge */}
              <div className="absolute bottom-3 left-3 bg-[#0F172A]/85 backdrop-blur-md border border-slate-700/80 rounded-xl px-3 py-1.5 text-[9.5px] font-mono text-slate-300 pointer-events-none shadow-xl flex items-center gap-2">
                <Compass className="w-3.5 h-3.5 text-sky-400 animate-spin-slow" />
                <span>Left-drag: Rotate X/Y | Right-drag / Shift-drag: Pan X/Y | Scroll: Zoom Z</span>
              </div>
            </div>

            {/* Right Panel: Selected 3D Node Deep Analysis */}
            <div className="w-full md:w-80 border-t md:border-t-0 md:border-l border-[var(--border-subtle)] bg-[var(--glass-bg)]/40 p-4 space-y-4 overflow-y-auto">
              {selectedNode ? (
                <div className="space-y-3 animate-fade-in">
                  <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] pb-2 text-[var(--accent-primary)]">
                    <BookOpen className="w-4 h-4" />
                    <h4 className="text-xs font-bold uppercase tracking-wider text-[var(--text-primary)]">
                      {selectedNode.tier === 0 ? 'Core 3D Concept' : `Tier ${selectedNode.tier} Sub-Node`}
                    </h4>
                  </div>

                  <div>
                    <h3 className="text-sm font-bold text-[var(--text-primary)] leading-snug">
                      {selectedNode.label}
                    </h3>
                    <span className="text-[8px] bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] font-mono font-medium px-2 py-0.5 rounded-full border border-[var(--border-subtle)] uppercase mt-1 inline-block">
                      Node ID: {selectedNode.id}
                    </span>
                  </div>

                  <div className="p-3 rounded-xl bg-[var(--card-bg)] border border-[var(--border-subtle)] text-xs text-[var(--text-primary)] leading-relaxed space-y-2">
                    <span className="text-[9px] font-bold text-[var(--text-secondary)] uppercase tracking-wider block">
                      AI 3D Deep Concept Analysis
                    </span>
                    <p>{selectedNode.summary}</p>
                  </div>

                  {/* 3D Connected Network Links */}
                  {graphData && (
                    <div className="space-y-1.5 pt-2 border-t border-[var(--border-subtle)]">
                      <span className="text-[9px] font-bold text-[var(--text-secondary)] uppercase tracking-wider block">
                        Connected 3D Pathways
                      </span>
                      <div className="space-y-1">
                        {graphData.edges
                          .filter((e) => e.from === selectedNode.id || e.to === selectedNode.id)
                          .map((edge, idx) => {
                            const otherId = edge.from === selectedNode.id ? edge.to : edge.from;
                            const otherNode = graphData.nodes.find((n) => n.id === otherId);
                            return (
                              <div
                                key={idx}
                                onClick={() => otherNode && setSelectedNode(otherNode)}
                                className="flex items-center justify-between p-2 rounded-lg bg-[var(--glass-bg)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--accent-primary)] cursor-pointer transition-all"
                              >
                                <span className="font-mono text-[var(--accent-primary)]">{edge.relation}</span>
                                <div className="flex items-center gap-1">
                                  <span className="truncate max-w-[100px]">{otherNode?.label}</span>
                                  <ArrowRight className="w-3 h-3 text-[var(--accent-primary)]" />
                                </div>
                              </div>
                            );
                          })}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="h-full flex flex-col items-center justify-center text-center p-6 space-y-2 text-[var(--text-secondary)]">
                  <Info className="w-6 h-6 text-[var(--accent-primary)]" />
                  <p className="text-xs font-medium">Click on any 3D node in the constellation to inspect concept breakdown.</p>
                </div>
              )}
            </div>
          </div>
          )
        )}
      </div>
    </div>,
    document.body
  );
};
